import type { AssetError } from "./errors.js";

export type AssetChannel = "latest" | "pinned" | "compatible" | "installed";

/** `win32-x64`, `linux-arm64-musl`, `darwin-arm64`, ...: what the running extension host is. */
export type HostTargetKey = string;

/** One downloadable build for a host target. Names come from the bundled definition, never from the network. */
export interface AssetVariant {
  /** Stable id of the build (`linux-x64-baseline`); part of the install path. */
  target: string;
  /**
   * Exact release asset name; `{version}` is replaced by the resolved release's version (for publishers that put it in the file name).
   * A RegExp is for a release that carries several program versions: the matching asset with the highest captured version (group 1)
   * is installed, and that version is the install's version.
   */
  assetName: string | RegExp;
  /** Top-level directory every archive entry must live in; it is stripped on extraction. `""` for an archive that has no top-level directory. */
  root: string;
  /** Path of the executable relative to the stripped root; `{minor}` is replaced by the installed version's `major.minor`. */
  executable: string;
}

/** Trusted internal smoke-test ids; the definition names one, the network never does. */
export type SmokeTestId = string;

export interface AssetDefinition {
  id: string;
  source: {
    kind: "github-release";
    owner: string;
    repo: string;
    /** The release tag must match this and capture the version (group 1). */
    tagPattern: RegExp;
  };
  channel: AssetChannel;
  /** For `pinned`. */
  releaseTag?: string;
  /** For `compatible`: a range of `>=a.b.c <d.e.f` comparators. */
  compatibleRange?: string;
  /** Builds per host target in preference order (a later one is tried when an earlier one fails its smoke test). */
  targets: Record<HostTargetKey, AssetVariant[]>;
  /** `github-digest`: `assets[].digest` (sha256) compared to the streamed archive. Missing digest fails closed. */
  verification: "github-digest";
  lifecycle: "background" | "on-demand";
  maxArchiveBytes: number;
  maxExtractedBytes: number;
  /** At least how many times its archive's size the unpacked program takes, for the free-space check before a download; default 1. */
  unpackRatio?: number;
  /** Largest single file in the archive; defaults to `maxExtractedBytes`. */
  maxEntryBytes?: number;
  maxEntries: number;
  /** Deepest directory nesting inside the archive (after the root is stripped); default 8. */
  maxDepth?: number;
  /** Give files the archive marks executable the owner-execute bit (a program that ships helper binaries and libraries). Everything else stays 0600. */
  preserveExecutableBits?: boolean;
  smokeTest?: SmokeTestId;
  /**
   * For a program that is run without a lease: how long a superseded version stays after its successor was installed. Not used on
   * Windows, where a running program cannot be moved aside and so is kept by that alone.
   */
  supersededGraceMs?: number;
  /** How long a resolved `latest` stays fresh before GitHub is asked again. */
  updateCheckIntervalMs: number;
}

export type AssetState =
  | "missing"
  | "resolving"
  | "downloading"
  | "verifying"
  | "extracting"
  | "smokeTesting"
  | "installed"
  | "ready"
  | "failed"
  | "cancelled"
  | "unsupported"
  | "disabled";

export interface AssetProvenance {
  /** `github-digest`: GitHub's own SHA-256 for the asset matched the streamed archive. Not a publisher signature. */
  level: "github-digest";
  signed: false;
  source: string;
  releaseId: number;
  tag: string;
  assetName: string;
  archiveSha256: string;
  /** True when the version is an earlier install standing in: the newest one could not be looked up, or its installation still runs. */
  stale: boolean;
}

/** A published install, as stored. `dir` and `executable` are relative to the asset's directory. */
export interface InstallRef {
  version: string;
  tag: string;
  releaseId: number;
  target: string;
  digest: string;
  assetName: string;
  installedAt: number;
  dir: string;
  executable: string;
  executableSize: number;
  executableSha256: string;
  /** Bytes of everything extracted (a program with many files); absent in installs made before it was recorded. */
  installBytes?: number;
}

export interface AssetHandle {
  /** Absolute path of the installed executable. Valid while a lease (or the active pointer) protects it. */
  path: string;
  version: string;
  tag: string;
  digest: string;
  provenance: AssetProvenance;
  /** Present when `lease: true` was requested; release it when the process using `path` is done. */
  lease?: AssetLease;
}

export interface AssetLease {
  release(): Promise<void>;
}

export interface AssetProgress {
  phase: "resolving" | "downloading" | "verifying" | "extracting" | "smokeTesting";
  receivedBytes: number;
  totalBytes?: number;
  /** Smoothed download speed; only while downloading and once enough time has passed to measure it. */
  bytesPerSecond?: number;
}

export interface AssetInstallInfo {
  version: string;
  tag: string;
  releaseId: number;
  target: string;
  digest: string;
  installedAt: number;
  /** Size of the install in bytes (every extracted file; the executable alone for older records). */
  size: number;
}

export interface AssetStatus {
  id: string;
  state: AssetState;
  channel: AssetChannel;
  target?: string;
  /** Set (state `unsupported`) when no build exists for this host; nothing is downloaded. */
  unsupportedReason?: string;
  progress?: AssetProgress;
  active?: AssetInstallInfo;
  /** How the active install was verified, as the manager recorded it (never a path). */
  provenance?: AssetProvenance;
  installedVersions: AssetInstallInfo[];
  lastCheckedAt?: number;
  /** The last check got no usable answer from GitHub (see `error`); an installed version (if any) is in use. */
  offline?: boolean;
  error?: { code: AssetError["code"]; message: string; retryAtMs?: number };
}

export interface AssetStatusEvent {
  id: string;
  status: AssetStatus;
}

export interface EnsureOptions {
  signal?: AbortSignal;
  /** Overrides the definition's channel for this call (`installed` never touches the network). */
  channel?: AssetChannel;
  /**
   * Return a lease protecting the returned version from cleanup, because the caller is about to run it. When a usable version is
   * installed it is returned at once and a due update runs in the background, unless `userInitiated` or `force` asks to wait for it.
   */
  lease?: boolean;
  /** A user asked for this: allowed even when automatic downloads are off. */
  userInitiated?: boolean;
  /** Ignore the update-check interval and the ETag cache's freshness. */
  force?: boolean;
}

/** One running install/update as the Operations registry consumes it (same field names as its resources). */
export interface AssetOperation {
  kind: "asset";
  id: string;
  tool: "asset_install";
  state: "running" | "terminating";
  startedAt: number;
  updatedAt: number;
  summary: string;
  cancellable: true;
  progress?: AssetProgress;
}

export interface CleanupReport {
  removed: string[];
  freedBytes: number;
  keptBytes: number;
  warnings: string[];
}
