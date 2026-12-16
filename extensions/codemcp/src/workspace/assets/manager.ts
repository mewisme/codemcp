import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { AssetError, cancelled, isAssetError, isUnavailable } from "./errors.js";
import { compareVersions, digestsEqual, lookupRelease, pickAsset, requireDigest, reviveRelease, satisfies, type ResolvedRelease } from "./github.js";
import { acquireLock, defaultLockDeps, type LockDeps } from "./lock.js";
import { downloadToFile, GITHUB_API_HOSTS, GITHUB_DOWNLOAD_HOSTS, nodeTransport, sleepMs, withRetry, type NetPolicy, type RetryOptions, type Transport } from "./net.js";
import { smokeTestFor, SMOKE_TESTS, type SmokeTest } from "./smoke.js";
import { AssetPaths, dirSize, emptyState, ensurePrivateDir, hostName, INSTALL_MARKER, parseRef, parseState, readJson, readLeases, writeJsonAtomic, writeLease, type StoredState } from "./store.js";
import { detectHost, targetKey, variantsFor, type HostFacts } from "./target.js";
import type { AssetChannel, AssetDefinition, AssetHandle, AssetInstallInfo, AssetLease, AssetOperation, AssetProgress, AssetProvenance, AssetState, AssetStatus, AssetStatusEvent, AssetVariant, CleanupReport, EnsureOptions, InstallRef } from "./types.js";
import { extractZip } from "./zip.js";

const MiB = 1024 * 1024;
const SWEEP_MS = 10 * 60_000;
/** A periodic sweep waits this long for the install lock before leaving that asset for the next run. */
const SWEEP_LOCK_MS = 2000;
const RETAIN_UNUSED_MS = 30 * 24 * 60 * 60_000;

export interface AssetManagerDeps {
  /** Private directory for all assets (`<globalStorage>/assets`). Never inside a project. */
  root: string;
  definitions: readonly AssetDefinition[];
  /** `false` blocks every automatic download (installed versions keep working). Defaults to allowed. */
  allowNetwork?: () => boolean;
  transport?: Transport;
  host?: () => HostFacts;
  now?: () => number;
  smokeTests?: Readonly<Record<string, SmokeTest>>;
  retry?: Partial<RetryOptions>;
  lockDeps?: LockDeps;
  lockTimeoutMs?: number;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Total bytes of installed versions kept per asset before unprotected ones are evicted. */
  maxCacheBytes?: number;
  /** Concurrent downloads across all assets. */
  downloadConcurrency?: number;
  isLeaseLive?: (pid: number, host: string) => boolean;
  /** How often every asset is swept (stale scratch, unused versions past retention, size quota). 0 disables the timer. Default 10 min. */
  sweepMs?: number;
  /** How long an unprotected installed version is kept after it was installed. Default 30 days. */
  retainMs?: number;
  /**
   * A directory that keeps verified archives named `<sha256>.zip` so repeated installs (test harnesses) skip the download. An archive
   * taken from it is hashed again and must equal the digest GitHub published, exactly like a downloaded one. Off by default.
   */
  archiveCache?: string;
  /** Test seams that pause the manager at the two points where a lease and a collection can meet; never set in production. */
  faults?: { beforeLease?: (dir: string) => Promise<void>; beforeRemove?: (dir: string) => Promise<void> };
}

interface Runtime {
  state: AssetState;
  progress?: AssetProgress;
  error?: { code: AssetError["code"]; message: string; retryAtMs?: number };
  offline?: boolean;
  /** Do not ask the network again before this time (a recent unavailable answer). */
  retryNotBefore?: number;
  /** Last download-speed sample (time, bytes) and the smoothed rate. */
  speed?: { at: number; bytes: number; rate?: number };
  snapshot?: { active?: InstallRef; previous?: InstallRef; installs: InstallRef[]; lastCheckedAt?: number };
}

interface Op {
  ctl: AbortController;
  waiters: number;
  promise: Promise<Resolved>;
  startedAt: number;
  updatedAt: number;
  summary: string;
}

interface Resolved {
  ref: InstallRef;
  stale: boolean;
}

class Semaphore {
  private free: number;
  private readonly queue: (() => void)[] = [];
  constructor(n: number) { this.free = Math.max(1, n); }
  async run<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve, reject) => {
      const go = (): void => { signal.removeEventListener("abort", onAbort); resolve(); };
      const onAbort = (): void => { const i = this.queue.indexOf(go); if (i >= 0) this.queue.splice(i, 1); reject(cancelled()); };
      this.queue.push(go);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    }
  }
}

const info = (r: InstallRef): AssetInstallInfo => ({ version: r.version, tag: r.tag, releaseId: r.releaseId, target: r.target, digest: r.digest, installedAt: r.installedAt, size: r.installBytes ?? r.executableSize });
/** The release asset a build names: `{version}` in the definition's name becomes the release's version. */
const assetNameOf = (v: AssetVariant, r: ResolvedRelease): string => v.assetName.replaceAll("{version}", r.version);
const ID = /^[a-z][a-z0-9-]{0,31}$/;
const provenanceOf = (def: AssetDefinition, ref: InstallRef, stale: boolean): AssetProvenance => ({ level: "github-digest", signed: false, source: `github.com/${def.source.owner}/${def.source.repo}`, releaseId: ref.releaseId, tag: ref.tag, assetName: ref.assetName, archiveSha256: ref.digest, stale });

/**
 * Downloads, verifies and keeps trusted third-party programs in private storage. See `index.ts` for the public API.
 * Network, filesystem locking, extraction and smoke tests are all behind seams the tests replace.
 */
export class AssetManager {
  private readonly defs = new Map<string, AssetDefinition>();
  private readonly runtime = new Map<string, Runtime>();
  private readonly ops = new Map<string, Op>();
  private readonly listeners = new Set<(e: AssetStatusEvent) => void>();
  private readonly dlGate: Semaphore;
  private readonly api: NetPolicy;
  private readonly dl: NetPolicy;
  private readonly retry: RetryOptions;
  private readonly now: () => number;
  private readonly lockDeps: LockDeps;
  private disposed = false;
  private sweeping = false;
  private readonly retainMs: number;
  private readonly sweeper: NodeJS.Timeout | undefined;
  private maxCacheBytes: number | undefined;

  constructor(private readonly deps: AssetManagerDeps) {
    for (const d of deps.definitions) {
      if (!ID.test(d.id)) throw new Error(`invalid asset id ${d.id}`);
      this.defs.set(d.id, d);
    }
    this.now = deps.now ?? Date.now;
    this.maxCacheBytes = deps.maxCacheBytes;
    this.lockDeps = deps.lockDeps ?? defaultLockDeps();
    this.dlGate = new Semaphore(deps.downloadConcurrency ?? 2);
    const base = { transport: deps.transport ?? nodeTransport(), maxRedirects: 3, headerTimeoutMs: deps.headerTimeoutMs ?? 30_000, idleTimeoutMs: deps.idleTimeoutMs ?? 60_000, userAgent: "codemcp-vscode-assets", now: this.now };
    this.api = { ...base, allowedHosts: GITHUB_API_HOSTS };
    this.dl = { ...base, allowedHosts: GITHUB_DOWNLOAD_HOSTS };
    this.retry = { attempts: 3, baseMs: 750, maxMs: 10_000, sleep: sleepMs, random: Math.random, ...deps.retry };
    this.retainMs = deps.retainMs ?? RETAIN_UNUSED_MS;
    const every = deps.sweepMs ?? SWEEP_MS;
    this.sweeper = every > 0 ? setInterval(() => void this.sweepAll(), every).unref() : undefined;
  }

  // ---- public API -------------------------------------------------------------------------------------------------

  /**
   * Changes how an asset is chosen while the manager runs (the user's settings): the channel, the exact tag for `pinned` and
   * how long a looked-up `latest` stays fresh. A tag must match the definition's own pattern, so a typo or an arbitrary string
   * never reaches GitHub. An install already running keeps the choice it started with.
   */
  configure(id: string, patch: { channel?: AssetChannel; releaseTag?: string | undefined; updateCheckIntervalMs?: number }): void {
    const def = this.def(id);
    const channel = patch.channel ?? def.channel;
    if (channel !== "latest" && channel !== "pinned" && channel !== "installed" && channel !== "compatible") throw new AssetError("metadata_invalid", "unknown channel");
    const tag = "releaseTag" in patch ? patch.releaseTag : def.releaseTag;
    if (channel === "pinned" && (tag === undefined || !def.source.tagPattern.test(tag))) throw new AssetError("metadata_invalid", "the pinned channel needs an exact release tag of the form the publisher uses");
    const interval = patch.updateCheckIntervalMs ?? def.updateCheckIntervalMs;
    if (!Number.isFinite(interval) || interval < 60_000) throw new AssetError("metadata_invalid", "the update check interval must be at least one minute");
    const rest: AssetDefinition = { ...def };
    delete rest.releaseTag;
    const next: AssetDefinition = { ...rest, channel, updateCheckIntervalMs: interval, ...(tag !== undefined && channel === "pinned" ? { releaseTag: tag } : {}) };
    if (next.channel === def.channel && next.releaseTag === def.releaseTag && next.updateCheckIntervalMs === def.updateCheckIntervalMs) return;
    this.defs.set(id, next);
    this.emit(id);
  }

  /** Total bytes of installed versions kept per asset before unprotected ones are evicted (applies at the next install or cleanup). */
  setMaxCacheBytes(bytes: number | undefined): void {
    this.maxCacheBytes = bytes;
  }

  onDidChange(listener: (e: AssetStatusEvent) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  /** Running installs, shaped like the Operations registry's resources. */
  operations(): AssetOperation[] {
    return [...this.ops.entries()].map(([id, op]): AssetOperation => {
      const rt = this.runtime.get(id);
      return { kind: "asset", id: `asset:${id}`, tool: "asset_install", state: op.ctl.signal.aborted ? "terminating" : "running", startedAt: op.startedAt, updatedAt: op.updatedAt, summary: op.summary, cancellable: true, ...(rt?.progress ? { progress: rt.progress } : {}) };
    });
  }

  /** Cancels a running install (all callers waiting on it get `cancelled`). The installed version is untouched. */
  cancel(id: string): boolean {
    const op = this.ops.get(id);
    if (!op) return false;
    op.ctl.abort();
    return true;
  }

  /**
   * The absolute path of the active install's executable when that install is intact, else undefined. Read-only: it starts nothing, asks
   * no network, takes no lock and emits no event, so a listener may call it from its own handler.
   */
  async installedPath(id: string): Promise<string | undefined> {
    const paths = this.paths(this.def(id).id);
    // No lock is taken, so a writer may be replacing state.json right now (Windows refuses to read it for a moment): look again a few
    // times, and never repair or rename anything from here.
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await readJson(paths.state);
      if (raw === undefined) return undefined;
      const active = raw === null ? undefined : parseState(raw)?.active;
      if (active !== undefined) return (await this.quickOk(paths, active)) ? paths.executable(active) : undefined;
      if (raw !== null) return undefined;
      await this.retry.sleep(20 * (attempt + 1), new AbortController().signal);
    }
    return undefined;
  }

  async status(id: string): Promise<AssetStatus> {
    const def = this.def(id);
    const paths = this.paths(id);
    const st = await this.loadState(paths);
    this.snapshot(id, st);
    return this.compose(def);
  }

  /**
   * The installed program, installing or updating it first when the channel says so. `installed` never uses the network.
   * Fast path (an installed version inside its check interval) takes no lock and makes no request.
   */
  async ensure(id: string, o: EnsureOptions = {}): Promise<AssetHandle> {
    const r = await this.obtain(id, o, false);
    return this.handle(this.def(id), r.ref, r.stale, o);
  }

  /** Forces a fresh download of the resolved release even if the same version is already installed. */
  async reinstall(id: string, o: EnsureOptions = {}): Promise<AssetHandle> {
    const r = await this.obtain(id, { ...o, force: true, userInitiated: true }, true);
    return this.handle(this.def(id), r.ref, r.stale, o);
  }

  /** Looks at the release the channel would install (network per the cache rules) without installing it. */
  async resolve(id: string, o: EnsureOptions = {}): Promise<{ tag: string; version: string; releaseId: number; target: string; assetName: string; size: number; sha256: string; fromCache: boolean }> {
    const def = this.def(id);
    const channel = o.channel ?? def.channel;
    if (channel === "installed") throw new AssetError("not_installed", "the installed channel does not look anything up");
    const variants = variantsFor(def, this.hostFacts());
    const signal = o.signal ?? new AbortController().signal;
    const paths = this.paths(id);
    await this.prepare(paths);
    const lock = await acquireLock(paths.lock, { signal, timeoutMs: this.deps.lockTimeoutMs ?? 120_000 }, this.lockDeps);
    try {
      const st = await this.loadState(paths);
      const before = st.cache?.fetchedAt;
      const release = await this.lookup(def, channel, st, o.force === true, signal);
      await this.save(paths, id, st);
      const asset = pickAsset(release, assetNameOf(variants[0]!, release));
      return { tag: release.tag, version: release.version, releaseId: release.id, target: variants[0]!.target, assetName: asset.name, size: asset.size, sha256: requireDigest(asset), fromCache: before !== undefined && st.cache?.fetchedAt === before };
    } finally {
      await lock.release();
    }
  }

  /** Switches back to the previous (last-known-good) version. */
  async rollback(id: string, signal: AbortSignal = new AbortController().signal): Promise<AssetInstallInfo> {
    const def = this.def(id);
    const paths = this.paths(id);
    await this.prepare(paths);
    const lock = await acquireLock(paths.lock, { signal, timeoutMs: this.deps.lockTimeoutMs ?? 120_000 }, this.lockDeps);
    try {
      const st = await this.loadState(paths);
      const prev = st.previous;
      if (!prev || !(await this.quickOk(paths, prev))) throw new AssetError("not_installed", "there is no previous version to go back to");
      const cur = st.active;
      st.active = prev;
      if (cur) st.previous = cur;
      else delete st.previous;
      await this.save(paths, id, st);
      this.set(def.id, { state: "ready" });
      return info(prev);
    } finally {
      await lock.release();
    }
  }

  /**
   * Checks the active install byte for byte. A damaged one is replaced by the previous version when that one is intact,
   * otherwise it is reinstalled from the network.
   */
  async repair(id: string, o: EnsureOptions = {}): Promise<{ action: "none" | "rolledBack" | "reinstalled" }> {
    const def = this.def(id);
    const paths = this.paths(id);
    await this.prepare(paths);
    const signal = o.signal ?? new AbortController().signal;
    const outcome = await this.withLock(paths, signal, async (): Promise<"none" | "rolledBack" | "install"> => {
      const st = await this.loadState(paths);
      if (st.active && (await this.fullOk(paths, st.active))) return "none";
      const bad = st.active;
      if (st.previous && (await this.fullOk(paths, st.previous))) {
        st.active = st.previous;
        delete st.previous;
        if (bad) st.installs = st.installs.filter((r) => r.dir !== bad.dir);
        await this.save(paths, id, st);
        if (bad) await this.removeDir(paths, bad.dir).catch(() => undefined);
        this.set(def.id, { state: "ready" });
        return "rolledBack";
      }
      if (bad) {
        st.installs = st.installs.filter((r) => r.dir !== bad.dir);
        delete st.active;
        await this.save(paths, id, st);
        await this.removeDir(paths, bad.dir).catch(() => undefined);
      }
      return "install";
    });
    if (outcome !== "install") return { action: outcome };
    await this.obtain(id, { ...o, force: true, userInitiated: true }, false);
    return { action: "reinstalled" };
  }

  private async withLock<T>(paths: AssetPaths, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    const lock = await acquireLock(paths.lock, { signal, timeoutMs: this.deps.lockTimeoutMs ?? 120_000 }, this.lockDeps);
    try {
      return await fn();
    } finally {
      await lock.release();
    }
  }

  /** Removes installs that are neither active, previous, nor leased (older ones first beyond the quota) and stale scratch space. */
  async cleanup(id?: string, o: { signal?: AbortSignal; purge?: boolean; lockTimeoutMs?: number } = {}): Promise<CleanupReport> {
    const report: CleanupReport = { removed: [], freedBytes: 0, keptBytes: 0, warnings: [] };
    for (const d of id === undefined ? [...this.defs.values()] : [this.def(id)]) {
      const paths = this.paths(d.id);
      await this.prepare(paths);
      const lock = await acquireLock(paths.lock, { signal: o.signal ?? new AbortController().signal, timeoutMs: o.lockTimeoutMs ?? this.deps.lockTimeoutMs ?? 120_000 }, this.lockDeps);
      try {
        const st = await this.loadState(paths);
        await this.sweep(paths);
        await this.gc(paths, d.id, st, report, o.purge === true);
      } finally {
        await lock.release();
      }
    }
    return report;
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.sweeper);
    for (const op of this.ops.values()) op.ctl.abort();
    this.listeners.clear();
  }

  /**
   * One sweep of every asset: stale scratch space, versions past their retention and versions over the size quota go; the active,
   * previous, pinned and leased ones stay. Runs on the timer, so collection does not depend on someone installing or asking.
   * A busy lock skips the asset until the next run. Never throws.
   */
  async sweepAll(): Promise<void> {
    if (this.disposed || this.sweeping) return;
    this.sweeping = true;
    try {
      for (const d of this.defs.values()) await this.cleanup(d.id, { lockTimeoutMs: SWEEP_LOCK_MS }).catch(() => undefined);
    } finally {
      this.sweeping = false;
    }
  }

  // ---- install orchestration --------------------------------------------------------------------------------------

  private def(id: string): AssetDefinition {
    const d = this.defs.get(id);
    if (!d) throw new AssetError("unknown_asset", "there is no such asset");
    return d;
  }

  private paths(id: string): AssetPaths {
    return new AssetPaths(this.deps.root, id);
  }

  private hostFacts(): HostFacts {
    return (this.deps.host ?? detectHost)();
  }

  private async prepare(paths: AssetPaths): Promise<void> {
    await ensurePrivateDir(paths.root);
    await ensurePrivateDir(paths.dir);
  }

  private async obtain(id: string, o: EnsureOptions, replace: boolean): Promise<Resolved> {
    const def = this.def(id);
    if (this.disposed) throw cancelled();
    const channel = o.channel ?? def.channel;
    let variants: AssetVariant[];
    try {
      variants = variantsFor(def, this.hostFacts());
    } catch (e) {
      this.set(id, { state: "unsupported", error: isAssetError(e) ? { code: e.code, message: e.message } : { code: "unsupported_target", message: "unsupported" } });
      throw e;
    }
    const paths = this.paths(id);
    await this.prepare(paths);
    const st = await this.loadState(paths);
    this.snapshot(id, st);
    const rt = this.runtime.get(id);
    if (!replace) {
      const fast = await this.fast(def, channel, st, o.force === true, paths);
      if (fast) return { ref: fast, stale: false };
    }
    if (channel === "installed") {
      if (st.active && (await this.quickOk(paths, st.active))) return { ref: st.active, stale: false };
      if (!this.ops.has(id)) this.set(id, { state: "missing" });
      throw new AssetError("not_installed", `${id} is not installed and the installed channel never downloads`);
    }
    const usable = await this.usableInstalled(def, channel, st, paths);
    if (!(this.deps.allowNetwork?.() ?? true) && o.userInitiated !== true) {
      if (usable) return { ref: usable, stale: true };
      if (!this.ops.has(id)) this.set(id, { state: "disabled" });
      throw new AssetError("disabled", "automatic downloads are turned off (setting codemcp.assets.autoDownload)");
    }
    // a recent "network unavailable" answer is reused instead of asking again on every call
    if (!replace && o.force !== true && o.userInitiated !== true && rt?.retryNotBefore !== undefined && this.now() < rt.retryNotBefore) {
      if (usable) return { ref: usable, stale: true };
      throw new AssetError(rt.error?.code ?? "network", rt.error?.message ?? "the network is unavailable", rt.error?.retryAtMs === undefined ? { retryable: true } : { retryable: true, retryAtMs: rt.error.retryAtMs });
    }
    return this.join(id, o.signal, `Installing ${id}`, (signal) => this.install(def, channel, variants, signal, o.force === true, replace));
  }

  private join(id: string, caller: AbortSignal | undefined, summary: string, start: (signal: AbortSignal) => Promise<Resolved>): Promise<Resolved> {
    let op = this.ops.get(id);
    if (!op) {
      const ctl = new AbortController();
      const created: Op = { ctl, waiters: 0, startedAt: this.now(), updatedAt: this.now(), summary, promise: undefined as unknown as Promise<Resolved> };
      created.promise = start(ctl.signal).finally(() => {
        if (this.ops.get(id) === created) this.ops.delete(id);
      });
      created.promise.catch(() => undefined);
      this.ops.set(id, created);
      op = created;
    }
    const joined = op;
    joined.waiters++;
    return new Promise<Resolved>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        caller?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = (): void => done(() => {
        if (--joined.waiters === 0) joined.ctl.abort();
        reject(cancelled());
      });
      if (caller?.aborted) return onAbort();
      caller?.addEventListener("abort", onAbort, { once: true });
      joined.promise.then((v) => done(() => resolve(v)), (e: unknown) => done(() => reject(e)));
    });
  }

  /** An installed version good enough to run without asking the network, or undefined. */
  private async fast(def: AssetDefinition, channel: AssetChannel, st: StoredState, force: boolean, paths: AssetPaths): Promise<InstallRef | undefined> {
    const a = st.active;
    if (!a || !(await this.quickOk(paths, a))) return undefined;
    if (channel === "installed") return a;
    if (channel === "pinned") return def.releaseTag !== undefined && a.tag === def.releaseTag && !force ? a : undefined;
    if (force) return undefined;
    if (channel === "compatible" && def.compatibleRange !== undefined && !satisfies(a.version, def.compatibleRange)) return undefined;
    const checked = st.lastCheckedAt;
    return checked !== undefined && this.now() - checked < def.updateCheckIntervalMs && this.now() >= checked ? a : undefined;
  }

  /** Newest installed version that satisfies the channel (pinned tag / compatible range), for offline fallback. */
  private async usableInstalled(def: AssetDefinition, channel: AssetChannel, st: StoredState, paths: AssetPaths): Promise<InstallRef | undefined> {
    const fits = (r: InstallRef): boolean => (channel === "pinned" ? r.tag === def.releaseTag : channel === "compatible" && def.compatibleRange !== undefined ? satisfies(r.version, def.compatibleRange) : true);
    const list = [...(st.active ? [st.active] : []), ...st.installs.filter((r) => r.dir !== st.active?.dir).sort((x, y) => compareVersions(y.version, x.version))];
    for (const r of list) if (fits(r) && (await this.quickOk(paths, r))) return r;
    return undefined;
  }

  private async install(def: AssetDefinition, channel: AssetChannel, variants: AssetVariant[], signal: AbortSignal, force: boolean, replace: boolean): Promise<Resolved> {
    const id = def.id;
    const paths = this.paths(id);
    this.set(id, { state: "resolving", progress: { phase: "resolving", receivedBytes: 0 } });
    try {
      const lock = await acquireLock(paths.lock, { signal, timeoutMs: this.deps.lockTimeoutMs ?? 120_000 }, this.lockDeps);
      try {
        const st = await this.loadState(paths);
        this.snapshot(id, st);
        await this.sweep(paths);
        // another window may have finished the same work while this one waited for the lock
        if (!replace) {
          const fast = await this.fast(def, channel, st, force, paths);
          if (fast) { this.set(id, { state: "ready" }); return { ref: fast, stale: false }; }
        }
        let release: ResolvedRelease;
        try {
          if (channel === "pinned" && !replace) {
            const have = st.installs.find((r) => r.tag === def.releaseTag);
            if (have && (await this.quickOk(paths, have))) {
              await this.activate(paths, id, st, have);
              this.set(id, { state: "ready" });
              return { ref: have, stale: false };
            }
          }
          release = await this.lookup(def, channel, st, force, signal);
          await this.save(paths, id, st);
        } catch (e) {
          const usable = isUnavailable(e) ? await this.usableInstalled(def, channel, st, paths) : undefined;
          if (usable && isAssetError(e)) {
            const retryAtMs = e.retryAtMs ?? this.now() + 5 * 60_000;
            this.set(id, { state: "ready", offline: true, error: { code: e.code, message: e.message, retryAtMs }, retryNotBefore: retryAtMs });
            if (st.active?.dir !== usable.dir) await this.activate(paths, id, st, usable);
            return { ref: usable, stale: true };
          }
          if (isUnavailable(e) && isAssetError(e)) this.set(id, { state: "failed", offline: true, error: { code: e.code, message: e.message, ...(e.retryAtMs === undefined ? {} : { retryAtMs: e.retryAtMs }) }, retryNotBefore: e.retryAtMs ?? this.now() + 60_000 });
          throw e;
        }
        if (channel === "compatible" && def.compatibleRange !== undefined && !satisfies(release.version, def.compatibleRange)) {
          const fit = await this.usableInstalled(def, channel, st, paths);
          if (fit) {
            if (st.active?.dir !== fit.dir) await this.activate(paths, id, st, fit);
            this.set(id, { state: "ready" });
            return { ref: fit, stale: false };
          }
          throw new AssetError("incompatible", `the newest release (${release.version}) is outside the supported range`);
        }
        let firstError: unknown;
        for (const [i, v] of variants.entries()) {
          try {
            const ref = await this.installVariant(def, paths, st, release, v, signal, replace);
            await this.publish(paths, id, st, ref, targetKey(this.hostFacts()));
            this.set(id, { state: "ready", offline: false });
            await this.gc(paths, id, st, { removed: [], freedBytes: 0, keptBytes: 0, warnings: [] }, false).catch(() => undefined);
            return { ref, stale: false };
          } catch (e) {
            firstError ??= e;
            const retryNext = isAssetError(e) && (e.code === "smoke_failed" || e.code === "asset_not_found") && i < variants.length - 1;
            if (!retryNext) throw e;
          }
        }
        throw firstError;
      } finally {
        await lock.release();
      }
    } catch (e) {
      if (isAssetError(e) && e.code === "cancelled") this.set(id, { state: "cancelled" });
      else if (!isUnavailable(e) || this.runtime.get(id)?.state !== "failed") this.set(id, { state: "failed", error: isAssetError(e) ? { code: e.code, message: e.message, ...(e.retryAtMs === undefined ? {} : { retryAtMs: e.retryAtMs }) } : { code: "storage", message: "the installation failed unexpectedly" } });
      throw e;
    }
  }

  /** The ETag-cached release lookup. Mutates `st` (cache and check time); the caller saves. */
  private async lookup(def: AssetDefinition, channel: AssetChannel, st: StoredState, force: boolean, signal: AbortSignal): Promise<ResolvedRelease> {
    if (channel === "pinned") {
      if (def.releaseTag === undefined) throw new AssetError("metadata_invalid", "the pinned channel has no tag");
      // A pinned release never changes, so a harness that keeps archives also keeps what GitHub said about it (and does not spend the
      // unauthenticated API quota of the machine on every run). The digest it holds is still compared with the archive's own hash.
      const memo = this.deps.archiveCache === undefined ? undefined : path.join(this.deps.archiveCache, `${def.id}-${def.releaseTag}.release.json`);
      if (memo !== undefined) {
        const known = reviveRelease(await readJson(memo), def);
        if (known !== undefined && known.tag === def.releaseTag) return known;
      }
      const r = await lookupRelease(def, { kind: "tag", tag: def.releaseTag }, this.api, this.retry, signal);
      if (r.status !== "ok") throw new AssetError("metadata_invalid", "unexpected conditional answer");
      if (memo !== undefined) {
        await mkdir(path.dirname(memo), { recursive: true }).then(() => writeJsonAtomic(memo, r.release)).catch(() => undefined);
      }
      return r.release;
    }
    const cached = st.cache ? reviveRelease(st.cache.release, def) : undefined;
    if (cached && st.cache && !force && this.now() - st.cache.fetchedAt < def.updateCheckIntervalMs && this.now() >= st.cache.fetchedAt) return cached;
    const r = await lookupRelease(def, { kind: "latest", ...(cached && st.cache && st.cache.etag !== "" ? { etag: st.cache.etag } : {}) }, this.api, this.retry, signal);
    if (r.status === "notModified") {
      if (!cached || !st.cache) throw new AssetError("metadata_invalid", "GitHub answered 'not modified' but nothing is cached");
      st.cache = { ...st.cache, fetchedAt: this.now() };
      st.lastCheckedAt = this.now();
      return cached;
    }
    st.cache = { etag: r.etag ?? "", fetchedAt: this.now(), release: r.release };
    st.lastCheckedAt = this.now();
    return r.release;
  }

  private async installVariant(def: AssetDefinition, paths: AssetPaths, st: StoredState, release: ResolvedRelease, v: AssetVariant, signal: AbortSignal, replace: boolean): Promise<InstallRef> {
    const id = def.id;
    const asset = pickAsset(release, assetNameOf(v, release));
    const digest = requireDigest(asset);
    if (asset.size > def.maxArchiveBytes) throw new AssetError("too_large", "the archive is larger than this asset allows");
    const dir = `${release.version}/${v.target}/${digest}`;
    const existing = st.installs.find((r) => r.dir === dir);
    if (existing && !replace && (await this.quickOk(paths, existing))) return existing;
    if (replace && (await readLeases(paths, (r) => this.leaseLive(r.pid, r.host))).has(dir)) throw new AssetError("in_use", "that version is running and cannot be replaced now");
    await ensurePrivateDir(paths.staging);
    const stage = path.join(paths.staging, randomBytes(8).toString("hex"));
    await mkdir(stage, { mode: 0o700 });
    const archive = path.join(stage, "archive.partial");
    const tree = path.join(stage, "tree");
    try {
      const cacheFile = this.deps.archiveCache === undefined ? undefined : path.join(this.deps.archiveCache, `${digest}.zip`);
      const fromCache = cacheFile === undefined ? undefined : await this.takeCached(cacheFile, archive, digest, asset.size);
      if (fromCache === undefined) this.set(id, { state: "downloading", progress: { phase: "downloading", receivedBytes: 0, totalBytes: asset.size } });
      const got = fromCache ?? await this.dlGate.run(
        () =>
          withRetry(
            () => downloadToFile(asset.url, archive, this.dl, signal, { maxBytes: def.maxArchiveBytes, expectedSize: asset.size, resume: true, onProgress: (n, t) => this.progress(id, { phase: "downloading", receivedBytes: n, ...(t === undefined ? {} : { totalBytes: t }) }) }),
            this.retry,
            signal,
          ),
        signal,
      );
      this.set(id, { state: "verifying", progress: { phase: "verifying", receivedBytes: got.bytes, totalBytes: got.bytes } });
      if (!digestsEqual(digest, got.sha256)) throw new AssetError("digest_mismatch", "the downloaded file does not match the SHA-256 GitHub published for it");
      if (cacheFile !== undefined && fromCache === undefined) await this.storeCached(archive, cacheFile);
      this.set(id, { state: "extracting", progress: { phase: "extracting", receivedBytes: 0 } });
      const extracted = await extractZip(archive, tree, {
        limits: { maxEntries: def.maxEntries, maxEntryBytes: def.maxEntryBytes ?? def.maxExtractedBytes, maxTotalBytes: def.maxExtractedBytes, maxPathLength: 200, maxDepth: def.maxDepth ?? 8, maxRatio: 200 },
        root: v.root,
        executables: new Set([v.executable]),
        keepExecutableBit: def.preserveExecutableBits === true,
        signal,
        onProgress: (written, total) => this.progress(id, { phase: "extracting", receivedBytes: written, totalBytes: total }),
      });
      await rm(archive, { force: true });
      const exe = path.join(tree, ...v.executable.split("/"));
      const est = await lstat(exe).catch(() => undefined);
      if (!est?.isFile()) throw new AssetError("unsafe_archive", "the archive does not contain the expected program");
      if (def.smokeTest !== undefined) {
        this.set(id, { state: "smokeTesting", progress: { phase: "smokeTesting", receivedBytes: 0 } });
        await smokeTestFor(def.smokeTest, this.deps.smokeTests ?? SMOKE_TESTS)({ executable: exe, version: release.version, signal });
      }
      const ref: InstallRef = { version: release.version, tag: release.tag, releaseId: release.id, target: v.target, digest, assetName: asset.name, installedAt: this.now(), dir, executable: v.executable, executableSize: est.size, executableSha256: await sha256File(exe), installBytes: extracted.totalBytes };
      await writeFile(path.join(tree, INSTALL_MARKER), JSON.stringify(ref), { mode: 0o600 });
      const final = paths.install(ref);
      await ensurePrivateDir(path.dirname(final));
      const leased = await readLeases(paths, (r) => this.leaseLive(r.pid, r.host));
      if (await lstat(final).then(() => true, () => false)) {
        if (leased.has(dir)) throw new AssetError("in_use", "that version is running and cannot be replaced now");
        await this.removeDir(paths, dir);
      }
      await rename(tree, final);
      this.set(id, { state: "installed", progress: { phase: "smokeTesting", receivedBytes: 0 } });
      return ref;
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Copies a cached archive into the staging area when it still hashes to the published digest; a stale or damaged cache entry is removed. */
  private async takeCached(cacheFile: string, archive: string, digest: string, size: number): Promise<{ sha256: string; bytes: number } | undefined> {
    try {
      const st = await lstat(cacheFile);
      if (!st.isFile() || st.size !== size) return undefined;
      await copyFile(cacheFile, archive);
      const sha256 = await sha256File(archive);
      if (digestsEqual(digest, sha256)) return { sha256, bytes: st.size };
      await rm(cacheFile, { force: true });
      await rm(archive, { force: true });
    } catch {
      /* no usable cache entry: download */
    }
    return undefined;
  }

  /** Keeps a verified download for later runs; a failure to write the cache never fails the install. */
  private async storeCached(archive: string, cacheFile: string): Promise<void> {
    const partial = `${cacheFile}.${randomBytes(4).toString("hex")}.partial`;
    try {
      await mkdir(path.dirname(cacheFile), { recursive: true });
      await copyFile(archive, partial);
      await rename(partial, cacheFile);
    } catch {
      await rm(partial, { force: true }).catch(() => undefined);
    }
  }

  private async activate(paths: AssetPaths, id: string, st: StoredState, ref: InstallRef): Promise<void> {
    if (st.active && st.active.dir !== ref.dir) st.previous = st.active;
    st.active = ref;
    if (st.previous?.dir === ref.dir) delete st.previous;
    await this.save(paths, id, st);
  }

  private async publish(paths: AssetPaths, id: string, st: StoredState, ref: InstallRef, hostKey: string | undefined): Promise<void> {
    st.installs = [...st.installs.filter((r) => r.dir !== ref.dir), ref];
    if (hostKey !== undefined) st.preferredVariant = { ...st.preferredVariant, [hostKey]: ref.target };
    st.lastCheckedAt = this.now();
    await this.activate(paths, id, st, ref);
  }

  // ---- verification ------------------------------------------------------------------------------------------------

  /** Cheap integrity check done on every use: a regular file of the recorded size, owned by this user. */
  private async quickOk(paths: AssetPaths, ref: InstallRef): Promise<boolean> {
    const st = await lstat(paths.executable(ref)).catch(() => undefined);
    if (!st?.isFile() || st.size !== ref.executableSize) return false;
    if (process.platform !== "win32" && typeof process.getuid === "function" && (st.uid !== process.getuid() || (st.mode & 0o022) !== 0)) return false;
    return true;
  }

  private async fullOk(paths: AssetPaths, ref: InstallRef): Promise<boolean> {
    if (!(await this.quickOk(paths, ref))) return false;
    return (await sha256File(paths.executable(ref)).catch(() => "")) === ref.executableSha256;
  }

  // ---- state -------------------------------------------------------------------------------------------------------

  private async loadState(paths: AssetPaths): Promise<StoredState> {
    const raw = await readJson(paths.state);
    const parsed = raw === undefined || raw === null ? undefined : parseState(raw);
    if (parsed) return parsed;
    if (raw !== undefined) await rename(paths.state, `${paths.state}.corrupt-${this.now()}`).catch(() => undefined);
    // state lost: adopt complete installs found on disk (each carries its own marker), newest becomes active
    const found = await this.scan(paths);
    const st = emptyState();
    st.installs = found;
    const newest = [...found].sort((a, b) => b.installedAt - a.installedAt)[0];
    if (newest) st.active = newest;
    return st;
  }

  private async scan(paths: AssetPaths): Promise<InstallRef[]> {
    const out: InstallRef[] = [];
    const ls = (d: string): Promise<string[]> => readdir(d).catch(() => []);
    for (const ver of await ls(paths.dir)) {
      if (ver.startsWith(".") || ver === "state.json") continue;
      for (const target of await ls(path.join(paths.dir, ver))) {
        for (const digest of await ls(path.join(paths.dir, ver, target))) {
          const ref = parseRef(await readJson(path.join(paths.dir, ver, target, digest, INSTALL_MARKER)));
          if (ref && ref.dir === `${ver}/${target}/${digest}`) out.push(ref);
        }
      }
    }
    return out;
  }

  private async save(paths: AssetPaths, id: string, st: StoredState): Promise<void> {
    await writeJsonAtomic(paths.state, st);
    this.snapshot(id, st);
  }

  /** Under the lock, nothing in staging belongs to a live installer: leftovers of crashed runs are removed. */
  private async sweep(paths: AssetPaths): Promise<void> {
    await rm(paths.staging, { recursive: true, force: true }).catch(() => undefined);
    await rm(paths.trash, { recursive: true, force: true }).catch(() => undefined);
  }

  private async removeDir(paths: AssetPaths, dir: string): Promise<void> {
    await ensurePrivateDir(paths.trash);
    const aside = path.join(paths.trash, randomBytes(6).toString("hex"));
    // Windows reports a directory that was just used (an antivirus scan, an exiting program) as busy for a moment: a few bounded retries.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(paths.install({ dir }), aside);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw e;
        await this.retry.sleep(50 * (attempt + 1), new AbortController().signal);
      }
    }
    // The version is out of the install path now; what cannot be deleted yet is left in the trash and swept with the next cleanup.
    await rm(aside, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => undefined);
  }

  private leaseLive(pid: number, host: string): boolean {
    if (this.deps.isLeaseLive) return this.deps.isLeaseLive(pid, host);
    return host !== hostName() || this.lockDeps.isAlive(pid);
  }

  private async gc(paths: AssetPaths, id: string, st: StoredState, report: CleanupReport, purge: boolean): Promise<void> {
    const leased = await readLeases(paths, (r) => this.leaseLive(r.pid, r.host));
    const keep = new Set([st.active?.dir, st.previous?.dir].filter((x): x is string => x !== undefined));
    const quota = this.maxCacheBytes ?? 600 * MiB;
    let used = 0;
    const sizes = new Map<string, number>();
    for (const r of st.installs) {
      const s = await dirSize(paths.install(r));
      sizes.set(r.dir, s);
      if (keep.has(r.dir)) used += s;
    }
    const rest = st.installs.filter((r) => !keep.has(r.dir)).sort((a, b) => b.installedAt - a.installedAt);
    const def = this.defs.get(id);
    for (const r of rest) {
      const s = sizes.get(r.dir) ?? 0;
      if (leased.has(r.dir)) {
        used += s;
        report.warnings.push(`${r.version} (${r.target}) is in use and was kept`);
        continue;
      }
      // Past its retention an unprotected version goes even under the size quota; the pinned version is exempt.
      const pinned = def?.channel === "pinned" && def.releaseTag === r.tag;
      const aged = !pinned && this.now() - r.installedAt > this.retainMs;
      if (!purge && !aged && used + s <= quota) {
        used += s;
        continue;
      }
      try {
        await this.deps.faults?.beforeRemove?.(r.dir);
        await this.removeDir(paths, r.dir);
        st.installs = st.installs.filter((x) => x.dir !== r.dir);
        report.removed.push(`${r.version} ${r.target}`);
        report.freedBytes += s;
      } catch {
        used += s;
        report.warnings.push(`${r.version} (${r.target}) could not be removed (in use?) and was kept`);
      }
    }
    if (used > quota) report.warnings.push("the cache is over its size limit but every remaining version is active, previous or in use");
    report.keptBytes += used;
    await this.save(paths, id, st);
  }

  // ---- handles, status ---------------------------------------------------------------------------------------------

  private async handle(def: AssetDefinition, ref: InstallRef, stale: boolean, o: EnsureOptions): Promise<AssetHandle> {
    const paths = this.paths(def.id);
    const provenance = provenanceOf(def, ref, stale);
    const out: AssetHandle = { path: paths.executable(ref), version: ref.version, tag: ref.tag, digest: ref.digest, provenance };
    if (o.lease === true) {
      // A lease and the collector share the install lock: either the lease is on disk before a cleanup looks, so the cleanup keeps
      // the version, or the cleanup finished first and the check below sees the version gone. There is no window in between.
      await this.deps.faults?.beforeLease?.(ref.dir);
      out.lease = await this.withLock(paths, o.signal ?? new AbortController().signal, async (): Promise<AssetLease> => {
        const st = await this.loadState(paths);
        const known = st.installs.some((r) => r.dir === ref.dir) && (await this.quickOk(paths, ref));
        if (!known) throw new AssetError("not_installed", "the version was removed while it was being selected; try again");
        const { file } = await writeLease(paths, { pid: this.lockDeps.pid, host: this.lockDeps.host, dir: ref.dir });
        return { release: () => rm(file, { force: true }) };
      });
    }
    return out;
  }

  private snapshot(id: string, st: StoredState): void {
    const rt = this.runtime.get(id) ?? { state: "missing" as AssetState };
    rt.snapshot = { ...(st.active ? { active: st.active } : {}), ...(st.previous ? { previous: st.previous } : {}), installs: st.installs, ...(st.lastCheckedAt === undefined ? {} : { lastCheckedAt: st.lastCheckedAt }) };
    this.runtime.set(id, rt);
  }

  private progress(id: string, p: AssetProgress): void {
    const rt = this.runtime.get(id);
    if (!rt) return;
    const at = this.now();
    const last = rt.speed;
    if (p.phase !== "downloading") delete rt.speed;
    else if (!last || p.receivedBytes < last.bytes) rt.speed = { at, bytes: p.receivedBytes };
    else if (at - last.at >= 500) {
      const inst = ((p.receivedBytes - last.bytes) * 1000) / (at - last.at);
      rt.speed = { at, bytes: p.receivedBytes, rate: last.rate === undefined ? inst : last.rate * 0.6 + inst * 0.4 };
    }
    rt.progress = rt.speed?.rate === undefined ? p : { ...p, bytesPerSecond: Math.round(rt.speed.rate) };
    const op = this.ops.get(id);
    if (op) op.updatedAt = this.now();
    this.emit(id);
  }

  private set(id: string, patch: Partial<Runtime> & { state: AssetState }): void {
    const cur = this.runtime.get(id) ?? { state: "missing" as AssetState };
    const next: Runtime = { ...cur, ...patch };
    if (patch.progress === undefined) delete next.progress;
    if (patch.progress?.phase !== "downloading") delete next.speed;
    if (patch.error === undefined && patch.state !== "failed") delete next.error;
    if (patch.offline === undefined && (patch.state === "ready" || patch.state === "installed")) delete next.offline;
    if (patch.retryNotBefore === undefined && patch.state === "ready" && patch.offline !== true) delete next.retryNotBefore;
    this.runtime.set(id, next);
    const op = this.ops.get(id);
    if (op) op.updatedAt = this.now();
    this.emit(id);
  }

  private compose(def: AssetDefinition): AssetStatus {
    const rt = this.runtime.get(def.id) ?? { state: "missing" as AssetState };
    const snap = rt.snapshot;
    let target: string | undefined;
    try {
      target = variantsFor(def, this.hostFacts())[0]?.target;
    } catch (e) {
      return { id: def.id, state: "unsupported", channel: def.channel, unsupportedReason: isAssetError(e) ? e.message : "unsupported", installedVersions: [] };
    }
    let state = rt.state;
    if (snap?.active && (state === "missing" || state === "installed")) state = "ready";
    if (!snap?.active && state === "ready") state = "missing";
    return {
      id: def.id,
      state,
      channel: def.channel,
      ...(target === undefined ? {} : { target }),
      ...(rt.progress ? { progress: rt.progress } : {}),
      ...(snap?.active ? { active: info(snap.active), provenance: provenanceOf(def, snap.active, rt.offline === true) } : {}),
      ...(snap?.previous ? { previous: info(snap.previous) } : {}),
      installedVersions: (snap?.installs ?? []).map(info).sort((a, b) => compareVersions(b.version, a.version)),
      ...(snap?.lastCheckedAt === undefined ? {} : { lastCheckedAt: snap.lastCheckedAt }),
      ...(rt.offline ? { offline: true } : {}),
      ...(rt.error ? { error: rt.error } : {}),
    };
  }

  private emit(id: string): void {
    if (this.listeners.size === 0) return;
    const def = this.defs.get(id);
    if (!def) return;
    const status = this.compose(def);
    for (const l of [...this.listeners]) {
      try {
        l({ id, status });
      } catch {
        // a listener failure must not break an install
      }
    }
  }
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const c of createReadStream(file)) h.update(c as Buffer);
  return h.digest("hex");
}
