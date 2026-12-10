// The Bun JavaScript/TypeScript Eval backend: the managed Bun binary (provisioned by the AssetManager, never a global `bun` or
// `node`) running the bundled worker (dist/eval/bun-worker.js) as a retained child process per kernel.
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { AssetError } from "../../assets/errors.js";
import type { AssetHandle, EnsureOptions } from "../../assets/types.js";
import type { BackendState, BackendStatus, EvalBackend, KernelHandle, KernelSpec } from "../types.js";
import { BunKernel, type InstallPolicy } from "./kernel.js";

export type { InstallDecision, InstallPolicy } from "./kernel.js";
export { InstallError, nameOfSpec, validateSpecs } from "./packages.js";

/** Where the worker entry sits inside the extension directory (built by scripts/bundle.mjs, shipped in the VSIX). */
export const BUN_WORKER_RELATIVE_PATH = "dist/eval/bun-worker.js";

/** The outcome of asking for the managed Bun. A non-ready answer is final for this call; the backend never falls back to another runtime. */
export type BunResolution =
  | { ok: true; path: string; version: string; /** Releases the lease that protects the binary from cleanup; called when the kernel is gone. */ release?: () => Promise<void> }
  | { ok: false; state: Exclude<BackendState, "ready">; reason: string; retryable: boolean };

export interface BunBackendDeps {
  /** Resolves the exact managed Bun binary (`AssetManager.ensure('bun')`, or a fixed path in tests). */
  resolveBun(signal: AbortSignal): Promise<BunResolution>;
  /** Absolute path of the bundled worker script. */
  workerPath: string;
  /**
   * Decides whether a cell may install packages. Without it, installs run with lifecycle scripts disabled and a request that asks for
   * scripts is refused; a manager passes a policy that asks the user.
   */
  installPolicy?: InstallPolicy;
  /** How long a cooperative cancel may take before the worker's process tree is killed. Default 1500 ms. */
  graceMs?: number;
  /** Default 15 s. */
  handshakeTimeoutMs?: number;
  /** Bound of one package install. Default 180 s. */
  installTimeoutMs?: number;
  /** Bytes of stdout+stderr kept per cell; the rest is dropped and reported. Default 16 MiB. */
  maxCellOutputBytes?: number;
}

const defaultPolicy: InstallPolicy = (req) => Promise.resolve(req.scripts ? { allow: false, reason: "installing packages with lifecycle scripts needs explicit approval" } : { allow: true });

/** Adapts the AssetManager to {@link BunBackendDeps.resolveBun}. The binary is leased while a kernel uses it. */
export function bunResolverFromAssets(assets: { ensure(id: string, o?: EnsureOptions): Promise<AssetHandle> }, opts: { userInitiated?: boolean } = {}): BunBackendDeps["resolveBun"] {
  return async (signal) => {
    try {
      const h = await assets.ensure("bun", { signal, lease: true, ...(opts.userInitiated ? { userInitiated: true } : {}) });
      return { ok: true, path: h.path, version: h.version, ...(h.lease ? { release: () => h.lease!.release() } : {}) };
    } catch (e) {
      if (!(e instanceof AssetError)) return { ok: false, state: "unavailable", reason: "the JavaScript runtime could not be prepared", retryable: true };
      switch (e.code) {
        case "unsupported_target":
          return { ok: false, state: "unsupported", reason: "this platform has no Bun build", retryable: false };
        case "busy":
        case "in_use":
          return { ok: false, state: "provisioning", reason: "the JavaScript runtime is being installed", retryable: true };
        case "network":
        case "timeout":
        case "rate_limited":
        case "http_error":
        case "not_installed":
          return { ok: false, state: "unavailable", reason: "the JavaScript runtime is not installed and could not be downloaded (offline?)", retryable: true };
        case "digest_missing":
        case "digest_malformed":
        case "digest_mismatch":
          return { ok: false, state: "unavailable", reason: "the JavaScript runtime download could not be verified", retryable: false };
        case "disabled":
          return { ok: false, state: "unavailable", reason: "automatic runtime downloads are turned off", retryable: false };
        case "cancelled":
          return { ok: false, state: "provisioning", reason: "the JavaScript runtime installation was cancelled", retryable: true };
        default:
          return { ok: false, state: "unavailable", reason: "the JavaScript runtime could not be installed", retryable: e.retryable };
      }
    }
  };
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export function createBunBackend(deps: BunBackendDeps): EvalBackend {
  const policy = deps.installPolicy ?? defaultPolicy;
  const probeOnce = async (signal: AbortSignal): Promise<{ status: BackendStatus; resolution?: Extract<BunResolution, { ok: true }> }> => {
    let r: BunResolution;
    try {
      r = await deps.resolveBun(signal);
    } catch {
      return { status: { runtime: "bun", state: "unavailable", reason: "the JavaScript runtime could not be resolved", retryable: true } };
    }
    if (!r.ok) return { status: { runtime: "bun", state: r.state, reason: r.reason, retryable: r.retryable } };
    if (!isAbsolute(r.path) || !(await isFile(r.path))) {
      await r.release?.();
      return { status: { runtime: "bun", state: "unavailable", reason: "the managed Bun runtime is missing or damaged", retryable: true } };
    }
    if (!isAbsolute(deps.workerPath) || !(await isFile(deps.workerPath))) {
      await r.release?.();
      return { status: { runtime: "bun", state: "unavailable", reason: "the bundled Eval worker is missing from this installation", retryable: false } };
    }
    return { status: { runtime: "bun", state: "ready", version: r.version }, resolution: r };
  };
  return {
    runtime: "bun",
    async probe(signal) {
      const { status, resolution } = await probeOnce(signal);
      await resolution?.release?.();
      return status;
    },
    async start(spec: KernelSpec, signal: AbortSignal): Promise<KernelHandle> {
      if (spec.runtime !== "bun") throw new ProtocolError("InvalidRequest", "this backend runs Bun kernels only");
      const { status, resolution } = await probeOnce(signal);
      if (!resolution) {
        throw new ProtocolError(status.state === "unsupported" ? "UnsupportedCapability" : "TransportUnavailable", `JavaScript runtime ${status.state}: ${status.reason ?? "not available"}`);
      }
      try {
        return await BunKernel.start(
          spec,
          {
            bunPath: resolution.path,
            workerPath: deps.workerPath,
            installPolicy: policy,
            graceMs: deps.graceMs ?? 1500,
            handshakeTimeoutMs: deps.handshakeTimeoutMs ?? 15000,
            installTimeoutMs: deps.installTimeoutMs ?? 180000,
            maxCellOutputBytes: deps.maxCellOutputBytes ?? 16 * 1024 * 1024,
            ...(resolution.release ? { release: resolution.release } : {}),
          },
          signal,
        );
      } catch (e) {
        await resolution.release?.();
        throw e;
      }
    },
  };
}
