// Eval: retained Python and Bun kernels behind one manager. `createEvalHost` is the single place that decides which backends exist.
import { join } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import type { AssetManager } from "../assets/index.js";
import { BUN_WORKER_RELATIVE_PATH, bunResolverFromAssets, createBunBackend } from "./bun/index.js";
import type { ToolBridge } from "./bridge.js";
import { EvalManager, type EvalLimits } from "./manager.js";
import { BUNDLED_RUNNER, createPythonBackend, pythonResolverFromAssets, type PythonBackendDeps } from "./python/index.js";
import type { EvalBackend, EvalRuntime } from "./types.js";

export { EvalManager, DEFAULT_LIMITS, scrubReason, type EvalCall, type EvalLimits, type EvalManagerDeps, type EvalOutput, type KernelOverview, type SessionInfo, type StopOutcome } from "./manager.js";
export { BRIDGE_LIMITS, createToolBridge, type BridgeCall, type CellBridge, type DefinedTool, type GatewayLink, type ToolBridge, type ToolBridgeDeps } from "./bridge.js";
export { FRAME_VERSION, FrameDecoder, FrameError, encodeFrame } from "./frames.js";
export { parseEvalArgs, parseSelector, type BoundSelector, type EvalArgs, type Selector } from "./sessions.js";
export { evalInterrupt, evalReset, evalRun, evalSessions, evalStatus } from "./tools.js";
export type { BackendStatus, EvalBackend, EvalLanguage, EvalRuntime } from "./types.js";

export interface EvalHostDeps {
  /** Private storage of this host (the extension's global storage); kernels get subdirectories of it. */
  storageDir: string | undefined;
  /** The extension's own folder: the bundled Python runner and the Bun worker are looked up below it. */
  extensionDir: string;
  /** The Asset Manager that provisions Bun and, on a machine without one, Python; without it only an installed Python works. */
  assets?: Pick<AssetManager, "ensure" | "status"> | undefined;
  workspaceRoots?: (() => readonly string[]) | undefined;
  isTrusted?: (() => boolean) | undefined;
  /** Extra options of the Python backend (a configured interpreter, limits). */
  python?: Partial<PythonBackendDeps> | undefined;
  /** Replaces the real backends: test doubles only. */
  backends?: Partial<Record<EvalRuntime, EvalBackend>> | undefined;
  limits?: Partial<EvalLimits> | undefined;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  /** Where the prelude's tool calls plug in; unset until the capability bridge exists. */
  toolBridge?: ToolBridge | undefined;
  now?: (() => number) | undefined;
  /** Whether a runtime is turned on (the `codemcp.eval.<runtime>.enabled` settings). Read on every probe and start; unset: both on. */
  enabled?: ((runtime: EvalRuntime) => boolean) | undefined;
}

/** A backend that answers `disabled` and refuses to start kernels while its setting is off. */
function gated(b: EvalBackend, enabled: () => boolean): EvalBackend {
  const why = `turned off in the codemcp.eval.${b.runtime}.enabled setting`;
  return {
    ...b,
    probe: (signal) => (enabled() ? b.probe(signal) : Promise.resolve({ runtime: b.runtime, state: "disabled" as const, reason: why, retryable: false })),
    start: (spec, signal) => (enabled() ? b.start(spec, signal) : Promise.reject(new ProtocolError("UnsupportedCapability", `the ${b.runtime} runtime is ${why}`))),
  };
}

/**
 * The Eval manager with both real backends registered. Runtime states for the Center page come from `runtimes(signal)` on the
 * result (state, version and a path-free reason per runtime); nothing is advertised as ready until its backend's probe says so.
 */
export function createEvalHost(deps: EvalHostDeps): EvalManager {
  const unavailable: Parameters<typeof createBunBackend>[0]["resolveBun"] = () => Promise.resolve({ ok: false, state: "unavailable", reason: "the runtime manager is not available", retryable: false });
  const backends: Partial<Record<EvalRuntime, EvalBackend>> = deps.backends ?? {
    python: gated(createPythonBackend({
      runnerPath: join(deps.extensionDir, BUNDLED_RUNNER),
      ...(deps.baseEnv !== undefined ? { env: deps.baseEnv } : {}),
      ...(deps.workspaceRoots !== undefined ? { workspaceRoots: deps.workspaceRoots } : {}),
      ...(deps.isTrusted !== undefined ? { trustWorkspace: deps.isTrusted } : {}),
      ...(deps.assets ? { managed: pythonResolverFromAssets(deps.assets) } : {}),
      ...deps.python,
    }), () => deps.enabled?.("python") ?? true),
    bun: gated(createBunBackend({ resolveBun: deps.assets ? bunResolverFromAssets(deps.assets) : unavailable, workerPath: join(deps.extensionDir, BUN_WORKER_RELATIVE_PATH) }), () => deps.enabled?.("bun") ?? true),
  };
  return new EvalManager({ backends, storageDir: deps.storageDir, baseEnv: deps.baseEnv, limits: deps.limits, now: deps.now, toolBridge: deps.toolBridge });
}
