// The runtime settings (`codemcp.eval.*`, `codemcp.assets.*`): read and checked in one place, then applied to the live Asset
// Manager and Eval manager without a reload. Free of `vscode` so the rules are testable: the caller passes a reader for one
// setting. A value that is not valid is never half-applied: the previous valid choice stays and the problem is reported, so the
// Center page can say what was ignored and why.
import { provisionPython, type AssetManager } from "./assets/index.js";
import type { EvalManager } from "./eval/manager.js";
import type { EvalRuntime } from "./eval/types.js";

export const BUN_CHANNELS = ["latest", "pinned", "installed"] as const;
export type BunChannel = (typeof BUN_CHANNELS)[number];

export interface RuntimeSettings {
  autoDownload: boolean;
  updateCheckIntervalHours: number;
  bun: { enabled: boolean; channel: BunChannel; /** The tag a pinned channel installs, normalised (`bun-v1.2.3`), or empty. */ tag: string };
  python: { enabled: boolean; /** The configured interpreter path; empty means auto-detect. */ interpreter: string };
}

export const LIMITS = { updateCheckIntervalHours: { min: 1, max: 720, default: 24 } } as const;

export interface RuntimeSettingsReading {
  settings: RuntimeSettings;
  /** Why something the user set was ignored, in words (never a path or a secret). */
  problems: string[];
}

/** `1.2.3`, `v1.2.3` and `bun-v1.2.3` all name the same Bun release tag. */
export function normalizeBunTag(raw: string): string | undefined {
  const m = /^(?:bun-)?v?(\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(raw.trim());
  return m ? `bun-v${m[1]!}` : undefined;
}

const int = (v: unknown, min: number, max: number): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined);

// eslint-disable-next-line no-control-regex
const hasControl = (s: string): boolean => /[\u0000-\u001f\u007f]/.test(s);

/** Reads every runtime setting through `get(key, default)` (key without the `codemcp.` prefix) and checks it. */
export function readRuntimeSettings(get: <T>(key: string, fallback: T) => T): RuntimeSettingsReading {
  const problems: string[] = [];
  const bool = (key: string, fallback: boolean): boolean => {
    const v: unknown = get<unknown>(key, fallback);
    if (typeof v === "boolean") return v;
    problems.push(`codemcp.${key} must be true or false; the default (${String(fallback)}) is used`);
    return fallback;
  };
  const num = (key: string, lim: { min: number; max: number; default: number }): number => {
    const v = int(get<unknown>(key, lim.default), lim.min, lim.max);
    if (v !== undefined) return v;
    problems.push(`codemcp.${key} must be a whole number from ${lim.min} to ${lim.max}; ${lim.default} is used`);
    return lim.default;
  };
  const channelRaw: unknown = get<unknown>("eval.bun.releaseChannel", "latest");
  let channel: BunChannel = "latest";
  if (typeof channelRaw === "string" && (BUN_CHANNELS as readonly string[]).includes(channelRaw)) channel = channelRaw as BunChannel;
  else problems.push("codemcp.eval.bun.releaseChannel must be latest, pinned or installed; latest is used");
  const versionRaw: unknown = get<unknown>("eval.bun.version", "");
  const versionText = typeof versionRaw === "string" ? versionRaw.trim() : "";
  const tag = normalizeBunTag(versionText);
  if (versionText !== "" && tag === undefined) problems.push("codemcp.eval.bun.version is not a Bun release (use a version such as 1.2.3 or a tag such as bun-v1.2.3)");
  if (channel === "pinned" && tag === undefined) {
    if (versionText === "") problems.push("the pinned channel needs codemcp.eval.bun.version; the latest channel is used until it is set");
    channel = "latest";
  }
  const interpRaw: unknown = get<unknown>("eval.python.interpreter", "");
  let interpreter = typeof interpRaw === "string" ? interpRaw.trim() : "";
  if (typeof interpRaw !== "string") problems.push("codemcp.eval.python.interpreter must be text; automatic detection is used");
  else if (interpreter.length > 1024 || hasControl(interpreter)) {
    problems.push("codemcp.eval.python.interpreter is not a usable path; automatic detection is used");
    interpreter = "";
  }
  return {
    settings: {
      autoDownload: bool("assets.autoDownload", true),
      updateCheckIntervalHours: num("assets.updateCheckIntervalHours", LIMITS.updateCheckIntervalHours),
      bun: { enabled: bool("eval.bun.enabled", true), channel, tag: tag ?? "" },
      python: { enabled: bool("eval.python.enabled", true), interpreter },
    },
    problems,
  };
}

export interface ApplyDeps {
  assets: Pick<AssetManager, "configure" | "cancel" | "ensure">;
  /** Whether the machine has a usable interpreter of its own, so none needs to be downloaded. */
  hasOwnPython(): Promise<boolean>;
  eval: Pick<EvalManager, "stopRuntime" | "forgetProbes">;
}

export interface ApplyResult {
  /** Kernels stopped because their runtime was turned off. */
  stopped: Record<EvalRuntime, number>;
  /** An install was started because the runtime or its channel now asks for one. */
  provisioning: boolean;
}

const HOUR = 60 * 60 * 1000;

/**
 * Puts `next` into effect. `before` is what was applied last (undefined at start-up): a runtime that is newly off has its
 * kernels stopped (and a Bun install cancelled), and a Bun that is newly on or on another channel or tag is provisioned in the
 * background when automatic downloads allow it. Nothing here blocks on the network.
 */
export async function applyRuntimeSettings(d: ApplyDeps, next: RuntimeSettings, before: RuntimeSettings | undefined): Promise<ApplyResult> {
  d.assets.configure("bun", { channel: next.bun.channel, releaseTag: next.bun.channel === "pinned" ? next.bun.tag : undefined, updateCheckIntervalMs: next.updateCheckIntervalHours * HOUR });
  d.assets.configure("python", { updateCheckIntervalMs: next.updateCheckIntervalHours * HOUR });
  d.eval.forgetProbes();
  const stopped: Record<EvalRuntime, number> = { python: 0, bun: 0 };
  if (before?.python.enabled === true && !next.python.enabled) {
    d.assets.cancel("python");
    stopped.python = await d.eval.stopRuntime("python", "the Python runtime was turned off in settings");
  }
  if (before?.bun.enabled === true && !next.bun.enabled) {
    d.assets.cancel("bun");
    stopped.bun = await d.eval.stopRuntime("bun", "the JavaScript runtime was turned off in settings");
  }
  const changed = before === undefined ? false : !before.bun.enabled || before.bun.channel !== next.bun.channel || before.bun.tag !== next.bun.tag || before.autoDownload !== next.autoDownload;
  const provisioning = before !== undefined && next.bun.enabled && next.bun.channel !== "installed" && next.autoDownload && changed;
  if (provisioning) d.assets.ensure("bun").catch(() => undefined);
  // Python is downloaded only for a machine without one: looked at again when a setting that decides it changed.
  const needsLook = before !== undefined && next.python.enabled && next.autoDownload && next.python.interpreter === "" && (!before.python.enabled || !before.autoDownload || before.python.interpreter !== "");
  if (needsLook) void provisionPython(d.assets, () => d.hasOwnPython());
  return { stopped, provisioning };
}
