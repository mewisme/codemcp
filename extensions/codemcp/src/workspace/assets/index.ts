/**
 * Asset Manager: verified, private, reversible provisioning of third-party programs (first: Bun).
 *
 * Public API (everything else in this directory is internal):
 *
 *   createAssetManager({ root, allowNetwork?, ... }): AssetManager      // root = <globalStorageUri>/assets
 *   activeAssetManager(): AssetManager | undefined                       // the manager the running extension created
 *   BUILTIN_ASSETS, BUN                                                  // trusted definitions bundled with the extension (the workspace half's manager)
 *   CAMOUFOX                                                             // the browser build; owned by its own manager in the UI half (see ui/camoufox-assets.ts), never part of BUILTIN_ASSETS
 *
 *   manager.ensure(id, { signal?, channel?, lease?, userInitiated?, force? }): Promise<AssetHandle>
 *       AssetHandle = { path, version, tag, digest, provenance, lease? }
 *       `path` is the absolute executable of the verified install; `provenance` = { level: "github-digest", signed: false,
 *       source, releaseId, tag, assetName, archiveSha256, stale }. `stale` is true when the network could not be used and an
 *       earlier install stands in. With `lease: true` the version cannot be garbage collected until `handle.lease.release()`.
 *       Rejects with AssetError (`.code`: unsupported_target before any request, disabled, not_installed, network,
 *       rate_limited, digest_missing, digest_mismatch, unsafe_archive, smoke_failed, cancelled, ...). Concurrent calls (and
 *       other VS Code windows) share one install. `channel: "installed"` never uses the network. Without `userInitiated`,
 *       automatic downloads obey `allowNetwork()` (setting `codemcp.assets.autoDownload`).
 *   manager.status(id): Promise<AssetStatus>      // state missing|resolving|downloading|verifying|extracting|smokeTesting|installed|ready|failed|cancelled|unsupported|disabled, progress, active/previous/installedVersions, offline, error. No paths.
 *   manager.onDidChange(listener): { dispose() }  // AssetStatusEvent { id, status } on every state or progress change
 *   manager.cancel(id): boolean                   // aborts a running install; the installed version is untouched
 *   manager.repair(id) / reinstall(id) / rollback(id) / cleanup(id?, { purge? }) / resolve(id)
 *   manager.operations(): AssetOperation[]        // running installs shaped like Operations registry resources (`kind: "asset"`)
 *   manager.dispose()
 *
 * Trust model: definitions are code, not data. Hosts, asset names, archive layout and smoke tests never come from the
 * network. An asset is installed only when GitHub's published `sha256:` digest equals the hash of the streamed archive
 * bytes (no digest => refused). That proves the bytes match what GitHub serves for the release, not a publisher signature.
 */
import { AssetManager, type AssetManagerDeps } from "./manager.js";
import { BUN } from "./bun.js";
import type { AssetDefinition } from "./types.js";

export { AssetManager, type AssetManagerDeps } from "./manager.js";
export { AssetError, isAssetError, type AssetErrorCode } from "./errors.js";
export { BUN } from "./bun.js";
export { CAMOUFOX, CAMOUFOX_TAG } from "./camoufox.js";
export type {
  AssetChannel,
  AssetDefinition,
  AssetHandle,
  AssetInstallInfo,
  AssetLease,
  AssetOperation,
  AssetProgress,
  AssetProvenance,
  AssetState,
  AssetStatus,
  AssetStatusEvent,
  AssetVariant,
  CleanupReport,
  EnsureOptions,
} from "./types.js";

export const BUILTIN_ASSETS: readonly AssetDefinition[] = [BUN];

export function createAssetManager(deps: Omit<AssetManagerDeps, "definitions"> & { definitions?: readonly AssetDefinition[] }): AssetManager {
  // `CODEMCP_ASSET_CACHE` (a directory) lets test harnesses reuse verified archives between runs; unset in production, so every install downloads.
  const cache = deps.archiveCache ?? (process.env["CODEMCP_ASSET_CACHE"] || undefined);
  return new AssetManager({ ...deps, definitions: deps.definitions ?? BUILTIN_ASSETS, ...(cache === undefined ? {} : { archiveCache: cache }) });
}

let current: AssetManager | undefined;

/** The manager created by the running extension (set by workspace activation); undefined before activation or after dispose. */
export const activeAssetManager = (): AssetManager | undefined => current;

export function setActiveAssetManager(m: AssetManager | undefined): void {
  current = m;
}

/**
 * Starts installing every background asset a moment after activation. Returns immediately; failures are recorded in the
 * asset's status and never thrown. Does nothing when automatic downloads are off or the target is unsupported.
 */
export function startBackgroundProvisioning(manager: Pick<AssetManager, "ensure">, opts: { delayMs?: number; signal?: AbortSignal; ids?: readonly string[] } = {}): void {
  const ids = opts.ids ?? BUILTIN_ASSETS.filter((d) => d.lifecycle === "background").map((d) => d.id);
  const timer = setTimeout(() => {
    for (const id of ids) manager.ensure(id, opts.signal ? { signal: opts.signal } : {}).catch(() => undefined);
  }, opts.delayMs ?? 3000);
  timer.unref?.();
  opts.signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
}
