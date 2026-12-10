// The Runtimes & Assets view of the workspace host: what the Asset Manager and the Eval manager really report, shaped for the
// Control Center (`inspect.runtimes`), and the few things the person may do from there (`runtimes.act`). Every action is
// re-validated here against live state; the page only names an action and, for two of them, an id this host listed.
import { ProtocolError } from "@codemcp/protocol";
import { isAssetError, type AssetManager, type AssetStatus } from "./assets/index.js";
import { scrubReason, type EvalManager } from "./eval/manager.js";
import type { BackendStatus } from "./eval/types.js";
import type { RuntimeSettingsReading } from "./runtime-settings.js";
import { isRuntimeAction, type AssetFact, type InstallFact, type KernelFact, type PendingFact, type RefusalReason, type RuntimeActResult, type RuntimeFact, type RuntimesFacts } from "./runtimes-facts.js";

export interface RuntimesDeps {
  assets: Pick<AssetManager, "status" | "operations" | "ensure" | "reinstall" | "rollback" | "cleanup" | "cancel">;
  eval: Pick<EvalManager, "runtimes" | "overview" | "stopResource" | "resetAny">;
  settings(): RuntimeSettingsReading;
  platform: string;
  arch: string;
  remoteName: string | null;
  isTrusted(): boolean;
  /** The workspace activation generation, when a workspace is active on this host. */
  generation(): number | undefined;
  grammars(): RuntimesFacts["grammars"];
}

const BUSY = new Set(["resolving", "downloading", "verifying", "extracting", "smokeTesting"]);
const KERNEL_ID = /^ek-[0-9a-f]{16}$/;
const ASSET_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MiB = 1024 * 1024;

const install = (i: { tag: string; version: string; size: number; installedAt: number }): InstallFact => ({ tag: i.tag, version: i.version, size: i.size, installedAt: i.installedAt });
const safe = (s: string): string => scrubReason(s);

export class Runtimes {
  constructor(private readonly d: RuntimesDeps) {}

  /** Why an action on an asset cannot be used right now, or null when it can. */
  private eligibility(id: string, s: AssetStatus): AssetFact["can"] {
    const cfg = this.d.settings().settings;
    const base: RefusalReason | null = s.state === "unsupported" ? "unsupported" : BUSY.has(s.state) ? "busy" : null;
    const net: RefusalReason | null = id === "bun" && !cfg.bun.enabled ? "turnedOff" : s.state === "unsupported" ? "unsupported" : s.channel === "installed" ? "installedChannel" : base;
    return {
      retry: net ?? (s.state === "ready" && s.offline !== true ? "alreadyReady" : null),
      reinstall: net,
      rollback: base ?? (s.previous === undefined ? "noPrevious" : null),
      cleanup: base,
    };
  }

  private assetFact(s: AssetStatus): AssetFact {
    const p = s.progress;
    return {
      id: s.id,
      state: s.state,
      channel: s.channel,
      ...(s.target !== undefined ? { target: s.target } : {}),
      ...(s.unsupportedReason !== undefined ? { unsupportedReason: safe(s.unsupportedReason) } : {}),
      ...(p ? { progress: { phase: p.phase, receivedBytes: p.receivedBytes, ...(p.totalBytes !== undefined ? { totalBytes: p.totalBytes } : {}), ...(p.bytesPerSecond !== undefined ? { bytesPerSecond: p.bytesPerSecond } : {}) } } : {}),
      ...(s.active ? { active: install(s.active) } : {}),
      ...(s.previous ? { previous: install(s.previous) } : {}),
      installedCount: s.installedVersions.length,
      ...(s.provenance ? { provenance: { level: s.provenance.level, signed: s.provenance.signed, source: s.provenance.source, tag: s.provenance.tag, assetName: s.provenance.assetName, archiveSha256: s.provenance.archiveSha256, stale: s.provenance.stale } } : {}),
      ...(s.lastCheckedAt !== undefined ? { lastCheckedAt: s.lastCheckedAt } : {}),
      ...(s.offline ? { offline: true } : {}),
      ...(s.error ? { error: { code: s.error.code, message: safe(s.error.message), ...(s.error.retryAtMs !== undefined ? { retryAtMs: s.error.retryAtMs } : {}) } } : {}),
      can: this.eligibility(s.id, s),
    };
  }

  private runtimeFact(b: BackendStatus): RuntimeFact {
    return { runtime: b.runtime, state: b.state, ...(b.version !== undefined ? { version: b.version } : {}), ...(b.reason !== undefined ? { reason: safe(b.reason) } : {}), ...(b.retryable !== undefined ? { retryable: b.retryable } : {}), ...(b.source !== undefined ? { source: b.source } : {}), ...(b.venv !== undefined ? { venv: b.venv } : {}) };
  }

  async facts(signal: AbortSignal): Promise<RuntimesFacts> {
    const { settings, problems } = this.d.settings();
    const gen = this.d.generation();
    const [bun, runtimes] = await Promise.all([this.d.assets.status("bun"), this.d.eval.runtimes(signal)]);
    const kernels: KernelFact[] = gen === undefined ? [] : this.d.eval.overview(gen).map((k) => ({ kernelId: k.kernelId, runtime: k.runtime, state: k.state, persistent: k.persistent, ageMs: k.ageMs, idleMs: k.idleMs, cellRunning: k.cellRunning, queued: k.queued }));
    const pending: PendingFact[] = this.d.assets.operations().map((o) => ({ id: o.id.replace(/^asset:/, ""), summary: safe(o.summary), state: o.state, startedAt: o.startedAt, ...(o.progress ? { progress: { phase: o.progress.phase, receivedBytes: o.progress.receivedBytes, ...(o.progress.totalBytes !== undefined ? { totalBytes: o.progress.totalBytes } : {}), ...(o.progress.bytesPerSecond !== undefined ? { bytesPerSecond: o.progress.bytesPerSecond } : {}) } } : {}) }));
    const grammars = this.d.grammars();
    return {
      platform: `${this.d.platform}-${this.d.arch}`,
      remote: this.d.remoteName,
      trusted: this.d.isTrusted(),
      activation: gen !== undefined,
      settings: {
        autoDownload: settings.autoDownload,
        updateCheckIntervalHours: settings.updateCheckIntervalHours,
        maxCacheSizeMB: settings.maxCacheSizeMB,
        bun: { enabled: settings.bun.enabled, channel: settings.bun.channel, tag: settings.bun.tag },
        python: { enabled: settings.python.enabled, customInterpreter: settings.python.interpreter !== "" },
        problems,
      },
      assets: [this.assetFact(bun)],
      runtimes: runtimes.map((r) => this.runtimeFact(r)),
      kernels,
      pending,
      ...(grammars ? { grammars } : {}),
    };
  }

  /** Runs one action the Center page asked for. Throws a `ProtocolError` for a request that is malformed. */
  async act(payload: Record<string, unknown>): Promise<RuntimeActResult> {
    const action = payload["action"];
    const target = payload["target"];
    if (!isRuntimeAction(action)) throw new ProtocolError("InvalidRequest", "unknown runtime action");
    if (typeof target !== "string") throw new ProtocolError("InvalidRequest", "this action needs a target");
    if (action === "stopKernel" || action === "resetKernel") return this.kernelAct(action, target);
    if (!ASSET_ID.test(target)) throw new ProtocolError("InvalidRequest", "invalid asset id");
    const status = await this.d.assets.status(target).catch(() => undefined);
    if (!status) throw new ProtocolError("InvalidRequest", "there is no such downloaded program");
    if (action === "cancelInstall") return this.d.assets.cancel(target) ? { ok: true, code: "installCancelled" } : { ok: false, code: "noInstall" };
    const why = this.eligibility(target, status)[action];
    if (why !== null) return { ok: false, code: "refused", reason: why };
    try {
      switch (action) {
        case "retry":
          // The install runs in the background: its progress is the page's job to show, not this answer's.
          this.d.assets.ensure(target, { userInitiated: true, force: true }).catch(() => undefined);
          return { ok: true, code: "started" };
        case "reinstall":
          this.d.assets.reinstall(target).catch(() => undefined);
          return { ok: true, code: "reinstallStarted" };
        case "rollback": {
          const i = await this.d.assets.rollback(target);
          return { ok: true, code: "rolledBack", detail: i.tag };
        }
        case "cleanup": {
          const r = await this.d.assets.cleanup(target);
          return { ok: true, code: "cleaned", removed: r.removed.length, freedMB: Math.round(r.freedBytes / MiB), kept: r.warnings.length };
        }
      }
    } catch (e) {
      return { ok: false, code: "failed", detail: isAssetError(e) ? safe(e.message) : "it failed unexpectedly" };
    }
  }

  private async kernelAct(action: "stopKernel" | "resetKernel", id: string): Promise<RuntimeActResult> {
    if (!KERNEL_ID.test(id)) throw new ProtocolError("InvalidRequest", "invalid kernel id");
    const gen = this.d.generation();
    if (gen === undefined) return { ok: false, code: "noActivation" };
    if (!this.d.eval.overview(gen).some((k) => k.kernelId === id)) return { ok: false, code: "kernelGone" };
    if (action === "stopKernel") {
      const r = await this.d.eval.stopResource(gen, "eval_kernel", id);
      return r.confirmed ? { ok: true, code: "kernelStopped" } : { ok: false, code: "kernelUnconfirmed" };
    }
    const r = await this.d.eval.resetAny(gen, id);
    return r.found ? { ok: true, code: "kernelReset" } : { ok: false, code: "kernelGone" };
  }
}
