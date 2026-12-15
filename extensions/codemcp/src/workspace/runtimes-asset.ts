// What the Runtimes & Assets page says about one downloaded program and what its buttons do, independent of which Asset Manager owns
// the program: Bun lives in the workspace half's manager, Camoufox in the UI half's. Both feed the same page rows through this module,
// so the facts, the reasons an action is unavailable and the actions themselves cannot drift apart.
import { ProtocolError } from "@codemcp/protocol";
import { isAssetError, type AssetManager, type AssetOperation, type AssetStatus } from "./assets/index.js";
import { scrubReason } from "./eval/manager.js";
import type { AssetFact, InstallFact, PendingFact, RefusalReason, RuntimeActResult } from "./runtimes-facts.js";

/** The asset ids the page may name (the id grammar of the Asset Manager). */
export const ASSET_ID = /^[a-z][a-z0-9-]{0,31}$/;

const BUSY = new Set(["resolving", "downloading", "verifying", "extracting", "smokeTesting"]);
const MiB = 1024 * 1024;
const safe = (s: string): string => scrubReason(s);
const install = (i: { tag: string; version: string; size: number; installedAt: number }): InstallFact => ({ tag: i.tag, version: i.version, size: i.size, installedAt: i.installedAt });

/** Why each button is unavailable for this program right now, or null when it may be used. `turnedOff`: the person switched this program off in settings. */
export function eligibilityOf(s: AssetStatus, turnedOff: boolean): AssetFact["can"] {
  const base: RefusalReason | null = s.state === "unsupported" ? "unsupported" : BUSY.has(s.state) ? "busy" : null;
  const net: RefusalReason | null = turnedOff ? "turnedOff" : s.state === "unsupported" ? "unsupported" : s.channel === "installed" ? "installedChannel" : base;
  return {
    retry: net ?? (s.state === "ready" && s.offline !== true ? "alreadyReady" : null),
    reinstall: net,
    rollback: base ?? (s.previous === undefined ? "noPrevious" : null),
    cleanup: base,
  };
}

/** A manager's status as the page's fact: nothing but what the manager reported, scrubbed of paths. */
export function assetFactOf(s: AssetStatus, can: AssetFact["can"]): AssetFact {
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
    can,
  };
}

/** The running installs of one manager, as the page lists them. */
export function pendingFactsOf(ops: readonly AssetOperation[]): PendingFact[] {
  return ops.map((o) => ({ id: o.id.replace(/^asset:/, ""), summary: safe(o.summary), state: o.state, startedAt: o.startedAt, ...(o.progress ? { progress: { phase: o.progress.phase, receivedBytes: o.progress.receivedBytes, ...(o.progress.totalBytes !== undefined ? { totalBytes: o.progress.totalBytes } : {}), ...(o.progress.bytesPerSecond !== undefined ? { bytesPerSecond: o.progress.bytesPerSecond } : {}) } } : {}) }));
}

export type AssetAction = "retry" | "reinstall" | "rollback" | "cleanup" | "cancelInstall";
export type ActingManager = Pick<AssetManager, "status" | "ensure" | "reinstall" | "rollback" | "cleanup" | "cancel">;

/** Runs one button for one program. Re-validates against the manager's live state; a request that cannot be real throws `InvalidRequest`. */
export async function actOnAsset(m: ActingManager, action: AssetAction, target: string, turnedOff: boolean): Promise<RuntimeActResult> {
  if (!ASSET_ID.test(target)) throw new ProtocolError("InvalidRequest", "invalid asset id");
  const status = await m.status(target).catch(() => undefined);
  if (!status) throw new ProtocolError("InvalidRequest", "there is no such downloaded program");
  if (action === "cancelInstall") return m.cancel(target) ? { ok: true, code: "installCancelled" } : { ok: false, code: "noInstall" };
  const why = eligibilityOf(status, turnedOff)[action];
  if (why !== null) return { ok: false, code: "refused", reason: why };
  try {
    switch (action) {
      case "retry":
        // The install runs in the background: its progress is the page's job to show, not this answer's.
        m.ensure(target, { userInitiated: true, force: true }).catch(() => undefined);
        return { ok: true, code: "started" };
      case "reinstall":
        m.reinstall(target).catch(() => undefined);
        return { ok: true, code: "reinstallStarted" };
      case "rollback": {
        const i = await m.rollback(target);
        return { ok: true, code: "rolledBack", detail: i.tag };
      }
      case "cleanup": {
        const r = await m.cleanup(target);
        return { ok: true, code: "cleaned", removed: r.removed.length, freedMB: Math.round(r.freedBytes / MiB), kept: r.warnings.length };
      }
    }
  } catch (e) {
    return { ok: false, code: "failed", detail: isAssetError(e) ? safe(e.message) : "it failed unexpectedly" };
  }
}
