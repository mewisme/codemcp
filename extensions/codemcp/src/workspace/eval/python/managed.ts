// The CPython CodeMCP downloads for a machine that has no usable one of its own (the `python` asset). It is only ever a
// fallback: the configured, active-environment, project and system interpreters are looked for first, by `resolver.ts`.
import { isAssetError, type AssetManager } from "../../assets/index.js";
import { ensureUntil } from "../ensure.js";
import type { BackendState } from "../types.js";
import type { Interpreter } from "./resolver.js";

export type ManagedPython =
  | { ok: true; interpreter: Interpreter; /** Releases the lease that protects the install from cleanup. */ release?: () => Promise<void> }
  | { ok: false; state: Exclude<BackendState, "ready">; reason: string; retryable: boolean; /** Starting a kernel downloads it. */ installable?: boolean };

/** `download`: install it now when it is missing (a kernel is starting); otherwise only report what is already there. */
export type ManagedPythonResolver = (signal: AbortSignal, download: boolean) => Promise<ManagedPython>;

const BUSY: Partial<Record<string, true>> = { resolving: true, downloading: true, verifying: true, extracting: true, smokeTesting: true };

export function pythonResolverFromAssets(assets: Pick<AssetManager, "ensure" | "status">): ManagedPythonResolver {
  return async (signal, download) => {
    try {
      if (!download) {
        const s = await assets.status("python");
        if (s.state === "unsupported") return { ok: false, state: "unsupported", reason: "CodeMCP has no Python build for this platform", retryable: false };
        if (!s.active) {
          if (BUSY[s.state]) return { ok: false, state: "provisioning", reason: "CodeMCP is downloading its own Python", retryable: true, installable: true };
          return { ok: false, state: "unavailable", reason: s.error ? `CodeMCP could not install its own Python: ${s.error.message}` : "CodeMCP has not downloaded its own Python yet", retryable: true, installable: true };
        }
      }
      const h = download ? await ensureUntil(assets, "python", { lease: true }, signal) : await assets.ensure("python", { signal, channel: "installed" });
      if (h === undefined) return { ok: false, state: "provisioning", reason: "CodeMCP is still downloading its own Python; try again shortly", retryable: true, installable: true };
      return { ok: true, interpreter: { executable: h.path, version: h.version, source: "managed", venv: false }, ...(h.lease ? { release: () => h.lease!.release() } : {}) };
    } catch (e) {
      if (!isAssetError(e)) return { ok: false, state: "unavailable", reason: "CodeMCP's own Python could not be prepared", retryable: true };
      switch (e.code) {
        case "unsupported_target":
          return { ok: false, state: "unsupported", reason: "CodeMCP has no Python build for this platform", retryable: false };
        case "disabled":
          return { ok: false, state: "unavailable", reason: "automatic runtime downloads are turned off", retryable: false };
        case "cancelled":
          return { ok: false, state: "provisioning", reason: "the download of CodeMCP's own Python was cancelled", retryable: true };
        case "digest_missing":
        case "digest_malformed":
        case "digest_mismatch":
          return { ok: false, state: "unavailable", reason: "CodeMCP's own Python download could not be verified", retryable: false };
        default:
          return { ok: false, state: "unavailable", reason: `CodeMCP could not install its own Python: ${e.message}`, retryable: true };
      }
    }
  };
}
