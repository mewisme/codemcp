/** Why an asset operation failed. Messages never contain paths, URLs with queries, or tokens. */
export type AssetErrorCode =
  | "unknown_asset"
  | "unsupported_target"
  | "disabled"
  | "not_installed"
  | "network"
  | "timeout"
  | "rate_limited"
  | "http_error"
  | "insecure_url"
  | "host_not_allowed"
  | "redirect_refused"
  | "release_not_found"
  | "metadata_invalid"
  | "prerelease"
  | "tag_mismatch"
  | "asset_not_found"
  | "ambiguous_asset"
  | "digest_missing"
  | "digest_malformed"
  | "digest_mismatch"
  | "too_large"
  | "size_mismatch"
  | "unsafe_archive"
  | "smoke_failed"
  | "incompatible"
  | "in_use"
  | "busy"
  | "storage"
  | "cancelled";

export class AssetError extends Error {
  readonly code: AssetErrorCode;
  /** True when repeating the same request may succeed (transient network, 5xx). */
  readonly retryable: boolean;
  /** Earliest time (epoch ms) a retry makes sense, when the server said so. */
  readonly retryAtMs: number | undefined;

  constructor(code: AssetErrorCode, message: string, opts: { retryable?: boolean; retryAtMs?: number; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "AssetError";
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.retryAtMs = opts.retryAtMs;
  }
}

export const isAssetError = (e: unknown): e is AssetError => e instanceof AssetError;

/** Errors that mean "the network or GitHub is not reachable right now": a usable installed version may stand in. */
export const isUnavailable = (e: unknown): boolean => isAssetError(e) && (e.code === "network" || e.code === "timeout" || e.code === "rate_limited" || (e.code === "http_error" && e.retryable));

export function cancelled(): AssetError {
  return new AssetError("cancelled", "the operation was cancelled");
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw cancelled();
}
