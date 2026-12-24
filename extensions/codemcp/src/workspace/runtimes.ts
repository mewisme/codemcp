// The Runtimes & Assets view of the workspace host: what the Asset Manager and the Eval manager really report, shaped for the
// Control Center (`inspect.runtimes`), and the few things the person may do from there (`runtimes.act`). Every action is
// re-validated here against live state; the page only names an action and, for two of them, an id this host listed.
import { ProtocolError } from "@codemcp/protocol";
import type { AssetManager } from "./assets/index.js";
import { scrubReason, type EvalManager } from "./eval/manager.js";
import type { BackendStatus } from "./eval/types.js";
import type { RuntimeSettingsReading } from "./runtime-settings.js";
import { actOnAsset, assetFactOf, eligibilityOf, pendingFactsOf } from "./runtimes-asset.js";
import { isRuntimeAction, type KernelFact, type RuntimeActResult, type RuntimeFact, type RuntimesFacts } from "./runtimes-facts.js";

export interface RuntimesDeps {
  assets: Pick<AssetManager, "status" | "operations" | "ensure" | "reinstall" | "cleanup" | "cancel">;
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

const KERNEL_ID = /^ek-[0-9a-f]{16}$/;

const safe = (s: string): string => scrubReason(s);

export class Runtimes {
  constructor(private readonly d: RuntimesDeps) {}

  private runtimeFact(b: BackendStatus): RuntimeFact {
    return { runtime: b.runtime, state: b.state, ...(b.version !== undefined ? { version: b.version } : {}), ...(b.reason !== undefined ? { reason: safe(b.reason) } : {}), ...(b.retryable !== undefined ? { retryable: b.retryable } : {}), ...(b.source !== undefined ? { source: b.source } : {}), ...(b.venv !== undefined ? { venv: b.venv } : {}) };
  }

  async facts(signal: AbortSignal): Promise<RuntimesFacts> {
    const { settings, problems } = this.d.settings();
    const gen = this.d.generation();
    const [bun, python, runtimes] = await Promise.all([this.d.assets.status("bun"), this.d.assets.status("python"), this.d.eval.runtimes(signal)]);
    const kernels: KernelFact[] = gen === undefined ? [] : this.d.eval.overview(gen).map((k) => ({ kernelId: k.kernelId, runtime: k.runtime, state: k.state, persistent: k.persistent, ageMs: k.ageMs, idleMs: k.idleMs, cellRunning: k.cellRunning, queued: k.queued }));
    const pending = pendingFactsOf(this.d.assets.operations());
    const grammars = this.d.grammars();
    return {
      platform: `${this.d.platform}-${this.d.arch}`,
      remote: this.d.remoteName,
      trusted: this.d.isTrusted(),
      activation: gen !== undefined,
      settings: {
        autoDownload: settings.autoDownload,
        updateCheckIntervalHours: settings.updateCheckIntervalHours,
        bun: { enabled: settings.bun.enabled, channel: settings.bun.channel, tag: settings.bun.tag },
        python: { enabled: settings.python.enabled, customInterpreter: settings.python.interpreter !== "" },
        problems,
      },
      assets: [assetFactOf(bun, eligibilityOf(bun, !settings.bun.enabled)), assetFactOf(python, eligibilityOf(python, !settings.python.enabled))],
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
    const { settings } = this.d.settings();
    return actOnAsset(this.d.assets, action, target, (target === "bun" || target === "python") && !settings[target].enabled);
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
