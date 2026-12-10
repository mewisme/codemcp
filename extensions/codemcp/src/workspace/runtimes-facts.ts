// What the workspace host tells the Control Center about runtimes and downloaded programs (`inspect.runtimes`). Types only, so the
// host and the page model share one definition. Every field is already safe to show: no path, no URL with a query, no code, no
// token and no owner of a kernel ever appears here.

export type AssetStateFact = "missing" | "resolving" | "downloading" | "verifying" | "extracting" | "smokeTesting" | "installed" | "ready" | "failed" | "cancelled" | "unsupported" | "disabled";

/** Why an action on a downloaded program cannot be used now (the page turns the code into words). */
export type RefusalReason = "turnedOff" | "installedChannel" | "unsupported" | "busy" | "alreadyReady" | "noPrevious";

export interface InstallFact { tag: string; version: string; size: number; installedAt: number }

export interface AssetFact {
  /** The asset's id (`bun`); the only value an action may name. */
  id: string;
  state: AssetStateFact;
  /** The channel the manager is using right now: latest, pinned, compatible or installed. */
  channel: string;
  /** The host build the manager picked (`windows-x64`), when it has one. */
  target?: string;
  unsupportedReason?: string;
  progress?: { phase: string; receivedBytes: number; totalBytes?: number; bytesPerSecond?: number };
  active?: InstallFact;
  previous?: InstallFact;
  installedCount: number;
  /** How the active install was verified, exactly as the Asset Manager recorded it. */
  provenance?: { level: string; signed: boolean; source: string; tag: string; assetName: string; archiveSha256: string; stale: boolean };
  lastCheckedAt?: number;
  offline?: boolean;
  error?: { code: string; message: string; retryAtMs?: number };
  /** Per action: null when it may be used now, otherwise why not. The host re-checks every request itself. */
  can: Record<"retry" | "reinstall" | "rollback" | "cleanup", RefusalReason | null>;
}

export interface RuntimeFact {
  runtime: "python" | "bun";
  state: "ready" | "provisioning" | "unavailable" | "unsupported" | "disabled";
  version?: string;
  reason?: string;
  retryable?: boolean;
  /** Python only: `configured`, `active-env`, `project` or `system`. */
  source?: string;
  venv?: boolean;
}

export interface KernelFact {
  /** Opaque kernel name: the only thing Stop and Reset may name. */
  kernelId: string;
  runtime: "python" | "bun";
  state: string;
  persistent: boolean;
  ageMs: number;
  idleMs: number;
  cellRunning: boolean;
  queued: number;
}

export interface PendingFact { id: string; summary: string; state: string; startedAt: number; progress?: { phase: string; receivedBytes: number; totalBytes?: number; bytesPerSecond?: number } }

export interface RuntimesFacts {
  /** The host's platform and architecture (`win32-x64`). */
  platform: string;
  /** `null` for a local workspace, otherwise the remote kind (`wsl`, `ssh-remote`, ...). */
  remote: string | null;
  trusted: boolean;
  /** Whether a workspace is active on this host (kernels belong to an activation). */
  activation: boolean;
  settings: {
    autoDownload: boolean;
    updateCheckIntervalHours: number;
    maxCacheSizeMB: number;
    bun: { enabled: boolean; channel: string; tag: string };
    python: { enabled: boolean; customInterpreter: boolean };
    /** Values that were ignored, in words. */
    problems: string[];
  };
  assets: AssetFact[];
  runtimes: RuntimeFact[];
  kernels: KernelFact[];
  pending: PendingFact[];
  grammars?: { release: string; total: number; linked: number; installed: number; notInstalled: number; invalid: number; downloadsAllowed: boolean };
}

export const RUNTIME_ACTIONS = ["retry", "reinstall", "rollback", "cleanup", "cancelInstall", "stopKernel", "resetKernel"] as const;
export type RuntimeAction = (typeof RUNTIME_ACTIONS)[number];
export const isRuntimeAction = (v: unknown): v is RuntimeAction => typeof v === "string" && (RUNTIME_ACTIONS as readonly string[]).includes(v);

/** What an action did. The editor turns `code` into words; the numbers fill in the blanks. */
export type ActCode = "started" | "reinstallStarted" | "rolledBack" | "cleaned" | "installCancelled" | "noInstall" | "refused" | "kernelStopped" | "kernelUnconfirmed" | "kernelReset" | "kernelGone" | "noActivation" | "failed";

export interface RuntimeActResult {
  ok: boolean;
  code: ActCode;
  reason?: RefusalReason;
  /** `rolledBack`: the tag now active. `failed`: the manager's own path-free explanation. */
  detail?: string;
  /** `cleaned`: how many versions were removed, how many MB that freed, how many stayed because they are in use. */
  removed?: number;
  freedMB?: number;
  kept?: number;
}
