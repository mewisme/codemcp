// The CPython Eval backend: finds an interpreter of the machine, else the one CodeMCP downloads, and starts retained kernels on it.
import { ProtocolError } from "@codemcp/protocol";
import type { BackendStatus, EvalBackend, KernelHandle, KernelSpec } from "../types.js";
import { PythonKernel } from "./kernel.js";
import type { ManagedPython, ManagedPythonResolver } from "./managed.js";
import { InterpreterResolver, type ConfiguredInterpreter, type Resolution } from "./resolver.js";

export { InterpreterResolver, SUPPORTED_RANGE, type ConfiguredInterpreter, type Interpreter, type Resolution } from "./resolver.js";
export { PythonKernel } from "./kernel.js";
export { pythonResolverFromAssets, type ManagedPython, type ManagedPythonResolver } from "./managed.js";

/** Where the packaged runner lives, relative to the extension folder (`scripts/bundle.mjs` copies it there). */
export const BUNDLED_RUNNER = "dist/eval/python/runner.py";

export interface PythonBackendDeps {
  /** Absolute path of runner.py (the bundled copy in the product, the source file in tests). */
  runnerPath: string;
  /** The extension host's environment: VIRTUAL_ENV, CONDA_PREFIX and PATH are looked at. Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** The user's configured interpreter, if any. When set it is the only candidate. */
  configured?: () => ConfiguredInterpreter | undefined;
  /** Workspace folders of the window: `%load` reads below them and `.venv` is looked up in them. */
  workspaceRoots?: () => readonly string[];
  /** Whether the workspace is trusted: only then may an interpreter inside it, or one its settings name, be started. Default false. */
  trustWorkspace?: () => boolean;
  /** Whether `%pip --env project` may modify the project's virtual environment. Default true (it is always explicit). */
  allowProjectPip?: boolean;
  /** Bytes of output kept per cell. Default 32 MiB. */
  maxOutputBytes?: number;
  /** Time a cooperative interrupt gets before the process tree is killed. Default 2000 ms. */
  interruptGraceMs?: number;
  /** Largest frame sent to the kernel (a cell's source). Default 8 MiB. */
  hostMaxFrameBytes?: number;
  startupTimeoutMs?: number;
  resolver?: InterpreterResolver;
  /** The downloaded interpreter used when the machine has no usable one (never instead of a configured one). */
  managed?: ManagedPythonResolver;
}

export interface PythonBackend extends EvalBackend {
  /** The interpreter a kernel started in `cwd` would use, and why none is available when it is not. Downloads nothing. */
  resolve(cwd?: string): Promise<Resolution | ManagedPython>;
}

export function createPythonBackend(deps: PythonBackendDeps): PythonBackend {
  const resolver = deps.resolver ?? new InterpreterResolver();
  const roots = (): readonly string[] => deps.workspaceRoots?.() ?? [];
  const find = async (cwd: string | undefined, signal: AbortSignal, download: boolean): Promise<Resolution | ManagedPython> => {
    const configured = deps.configured?.();
    const own = await resolver.resolve({ configured, env: deps.env ?? process.env, roots: roots(), cwd, trustWorkspace: deps.trustWorkspace?.() ?? false });
    // A configured interpreter is the user's choice: when it is broken that is said, not papered over with another one.
    if (own.ok || configured !== undefined || !deps.managed) return own;
    const managed = await deps.managed(signal, download);
    return managed.ok ? managed : { ...managed, reason: `${own.reason}; ${managed.reason}` };
  };
  const resolve = (cwd?: string): Promise<Resolution | ManagedPython> => find(cwd, new AbortController().signal, false);

  return {
    runtime: "python",
    resolve,
    forget: () => resolver.forget(),
    async probe(signal: AbortSignal): Promise<BackendStatus> {
      const r = await find(undefined, signal, false);
      if (signal.aborted) return { runtime: "python", state: "unavailable", reason: "the check was cancelled", retryable: true };
      if (r.ok) return { runtime: "python", state: "ready", version: r.interpreter.version, source: r.interpreter.source, venv: r.interpreter.venv };
      return { runtime: "python", state: "state" in r ? r.state : "unavailable", reason: r.reason, retryable: r.retryable, ...("installable" in r && r.installable === true ? { installable: true } : {}) };
    },
    async start(spec: KernelSpec, signal: AbortSignal): Promise<KernelHandle> {
      const r = await find(spec.cwd, signal, true);
      if (!r.ok) throw new ProtocolError("UnsupportedCapability", `Python is not available: ${r.reason}`);
      const release = "release" in r ? r.release : undefined;
      return PythonKernel.launch(
        {
          ...(release ? { release } : {}),
          interpreter: r.interpreter,
          runnerPath: deps.runnerPath,
          spec,
          roots: roots().length > 0 ? roots() : [spec.cwd],
          allowProjectPip: deps.allowProjectPip ?? true,
          maxOutputBytes: deps.maxOutputBytes ?? 32 * 1024 * 1024,
          interruptGraceMs: deps.interruptGraceMs ?? 2000,
          hostMaxFrameBytes: deps.hostMaxFrameBytes ?? 8 * 1024 * 1024,
          startupTimeoutMs: deps.startupTimeoutMs ?? 20000,
        },
        signal,
      ).catch(async (e: unknown) => {
        await release?.();
        throw e;
      });
    },
  };
}
