// The CPython Eval backend: finds an interpreter (never installs one) and starts retained kernels on it.
import { ProtocolError } from "@codemcp/protocol";
import type { BackendStatus, EvalBackend, KernelHandle, KernelSpec } from "../types.js";
import { PythonKernel } from "./kernel.js";
import { InterpreterResolver, type ConfiguredInterpreter, type Resolution } from "./resolver.js";

export { InterpreterResolver, SUPPORTED_RANGE, type ConfiguredInterpreter, type Interpreter, type Resolution } from "./resolver.js";
export { PythonKernel } from "./kernel.js";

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
  /** Whether a workspace-scoped interpreter setting may be honoured. Default false. */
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
}

export interface PythonBackend extends EvalBackend {
  /** The interpreter a kernel started in `cwd` would use, and why none is available when it is not. */
  resolve(cwd?: string): Promise<Resolution>;
}

export function createPythonBackend(deps: PythonBackendDeps): PythonBackend {
  const resolver = deps.resolver ?? new InterpreterResolver();
  const roots = (): readonly string[] => deps.workspaceRoots?.() ?? [];
  const resolve = (cwd?: string): Promise<Resolution> =>
    resolver.resolve({ configured: deps.configured?.(), env: deps.env ?? process.env, roots: roots(), cwd, trustWorkspace: deps.trustWorkspace?.() ?? false });

  return {
    runtime: "python",
    resolve,
    async probe(signal: AbortSignal): Promise<BackendStatus> {
      const r = await resolve();
      if (signal.aborted) return { runtime: "python", state: "unavailable", reason: "the check was cancelled", retryable: true };
      if (r.ok) return { runtime: "python", state: "ready", version: r.interpreter.version, source: r.interpreter.source, venv: r.interpreter.venv };
      return { runtime: "python", state: "unavailable", reason: r.reason, retryable: r.retryable };
    },
    async start(spec: KernelSpec, signal: AbortSignal): Promise<KernelHandle> {
      const r = await resolve(spec.cwd);
      if (!r.ok) throw new ProtocolError("UnsupportedCapability", `Python is not available: ${r.reason}`);
      return PythonKernel.launch(
        {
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
      );
    },
  };
}
