import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, rename, rm, rmdir, stat, statfs, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { AssetError, cancelled, isAssetError, isUnavailable, storageError } from "./errors.js";
import { chooseAsset, compareVersions, digestsEqual, lookupRelease, requireDigest, reviveRelease, satisfies, type ResolvedRelease } from "./github.js";
import { acquireLock, defaultLockDeps, heartbeat, type Lock, type LockDeps } from "./lock.js";
import { downloadToFile, GITHUB_API_HOSTS, GITHUB_DOWNLOAD_HOSTS, nodeTransport, sleepMs, withRetry, type NetPolicy, type RetryOptions, type Transport } from "./net.js";
import { smokeTestFor, SMOKE_TESTS, type SmokeTest } from "./smoke.js";
import { AssetPaths, dirSize, emptyState, ensurePrivateDir, hostName, INSTALL_MARKER, isBusy, LEASE_HEARTBEAT_MS, parseRef, parseState, readJson, readLeases, StaleLeases, UNREADABLE, whileBusy, writeJsonAtomic, writeLease, type StoredState } from "./store.js";
import { detectHost, targetKey, variantsFor, type HostFacts } from "./target.js";
import type { AssetChannel, AssetDefinition, AssetHandle, AssetInstallInfo, AssetLease, AssetOperation, AssetProgress, AssetProvenance, AssetState, AssetStatus, AssetStatusEvent, AssetVariant, CleanupReport, EnsureOptions, InstallRef } from "./types.js";
import { extractTarGz } from "./tar.js";
import { extractZip } from "./zip.js";

const SWEEP_MS = 10 * 60_000;
/** A periodic sweep waits this long for the state lock before leaving that asset for the next run. */
const SWEEP_LOCK_MS = 2000;
/** An unfinished download nobody continued for this long is deleted. */
const KEEP_DOWNLOAD_MS = 7 * 24 * 60 * 60_000;
/** After a check or an update that failed while an installed version works, the next one waits at least this long. */
const RETRY_LATER_MS = 5 * 60_000;
/** Listeners hear about the bytes of one phase at most this often. */
const PROGRESS_MS = 250;
/** What a crash between writing and renaming the state leaves behind, and states that were set aside as damaged. */
const STATE_TMP = /^state\.json\.[0-9a-f]+\.tmp$/;
const STATE_CORRUPT = /^state\.json\.corrupt-\d{13}$/;
const RUNNING = "that version is running and cannot be replaced now; close what uses it (its browser windows or running cells) and try again";

export interface AssetManagerDeps {
  /** Private directory for all assets (`<globalStorage>/assets`). Never inside a project. */
  root: string;
  definitions: readonly AssetDefinition[];
  /** `false` blocks every automatic download (installed versions keep working). Defaults to allowed. */
  allowNetwork?: () => boolean;
  /** `false` keeps the sweep from updating that asset (its runtime is turned off). Defaults to allowed. */
  autoUpdate?: (id: string) => boolean;
  transport?: Transport;
  host?: () => HostFacts;
  now?: () => number;
  smokeTests?: Readonly<Record<string, SmokeTest>>;
  retry?: Partial<RetryOptions>;
  lockDeps?: LockDeps;
  lockTimeoutMs?: number;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Concurrent downloads across all assets. */
  downloadConcurrency?: number;
  isLeaseLive?: (pid: number, host: string) => boolean;
  /** Bytes this user may still write on the disk that holds `dir`; undefined when unknown. Defaults to asking the file system. */
  freeBytes?: (dir: string) => Promise<number | undefined>;
  /** How often every asset is swept (stale scratch, superseded versions) and updated. 0 disables the timer. Default 10 min. */
  sweepMs?: number;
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
  /** When listeners last heard about the bytes of the running phase. */
  told?: { phase: AssetProgress["phase"]; at: number };
  /** Last download-speed sample (time, bytes) and the smoothed rate. */
  speed?: { at: number; bytes: number; rate?: number };
  snapshot?: { active?: InstallRef; installs: InstallRef[]; lastCheckedAt?: number };
}

interface Op {
  ctl: AbortController;
  waiters: number;
  promise: Promise<Resolved>;
  startedAt: number;
  updatedAt: number;
  summary: string;
  /** Someone cancelled this download on purpose: what arrived is deleted instead of being kept for the next run. */
  discard: boolean;
}

interface Resolved {
  ref: InstallRef;
  stale: boolean;
}

const freeBytes = (dir: string): Promise<number | undefined> => statfs(dir).then((s) => s.bavail * s.bsize, () => undefined);
const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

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
  private readonly staleLeases = new StaleLeases();
  private host: HostFacts | undefined;
  private disposed = false;
  private sweeping = false;
  private readonly sweeper: NodeJS.Timeout | undefined;

  constructor(private readonly deps: AssetManagerDeps) {
    for (const d of deps.definitions) {
      if (!ID.test(d.id)) throw new Error(`invalid asset id ${d.id}`);
      this.defs.set(d.id, d);
    }
    this.now = deps.now ?? Date.now;
    this.lockDeps = deps.lockDeps ?? defaultLockDeps();
    this.dlGate = new Semaphore(deps.downloadConcurrency ?? 2);
    const base = { transport: deps.transport ?? nodeTransport(), maxRedirects: 3, headerTimeoutMs: deps.headerTimeoutMs ?? 30_000, idleTimeoutMs: deps.idleTimeoutMs ?? 60_000, userAgent: "codemcp-vscode-assets", now: this.now };
    this.api = { ...base, allowedHosts: GITHUB_API_HOSTS };
    this.dl = { ...base, allowedHosts: GITHUB_DOWNLOAD_HOSTS };
    this.retry = { attempts: 3, baseMs: 750, maxMs: 10_000, sleep: sleepMs, random: Math.random, ...deps.retry };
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

  /** Cancels a running install (all callers waiting on it get `cancelled`) and drops its download. The installed version is untouched. */
  cancel(id: string): boolean {
    const op = this.ops.get(id);
    if (!op) return false;
    op.discard = true;
    op.ctl.abort();
    return true;
  }

  /**
   * The absolute path of the active install's executable when that install is intact, else undefined. Read-only: it starts nothing, asks
   * no network, takes no lock and emits no event, so a listener may call it from its own handler.
   */
  async installedPath(id: string): Promise<string | undefined> {
    const paths = this.paths(this.def(id).id);
    // No lock is taken: never repair or rename anything from here.
    const active = parseState(await readJson(paths.state))?.active;
    return active !== undefined && (await this.quickOk(paths, active)) ? paths.executable(active) : undefined;
  }

  async status(id: string): Promise<AssetStatus> {
    const def = this.def(id);
    const paths = this.paths(id);
    const st = await this.loadState(paths);
    this.snapshot(id, st);
    const rt = this.runtime.get(id);
    // an install that ended badly here says nothing about a working version, for example one another window installed since
    if (rt && (rt.state === "failed" || rt.state === "cancelled" || rt.state === "disabled") && (await this.works(paths, st))) rt.state = "ready";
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
    this.builds(def);
    const signal = o.signal ?? new AbortController().signal;
    const paths = this.paths(id);
    await this.prepare(paths);
    const st = await this.loadState(paths);
    const variants = this.builds(def, st);
    const before = st.cache?.fetchedAt;
    const release = await this.lookup(def, channel, st, o.force === true, signal);
    await this.keepLookup(paths, id, signal, st);
    const { asset, version } = chooseAsset(release, variants[0]!.assetName);
    return { tag: release.tag, version, releaseId: release.id, target: variants[0]!.target, assetName: asset.name, size: asset.size, sha256: requireDigest(asset), fromCache: before !== undefined && st.cache?.fetchedAt === before };
  }

  /** Checks the active install byte for byte; a damaged one is removed and reinstalled from the network. */
  async repair(id: string, o: EnsureOptions = {}): Promise<{ action: "none" | "reinstalled" }> {
    this.def(id);
    const paths = this.paths(id);
    await this.prepare(paths);
    const signal = o.signal ?? new AbortController().signal;
    const intact = await this.withLock(paths, signal, async (): Promise<boolean> => {
      const st = await this.loadState(paths);
      if (st.active && (await this.fullOk(paths, st.active))) return true;
      const bad = st.active;
      if (bad) {
        st.installs = st.installs.filter((r) => r.dir !== bad.dir);
        delete st.active;
        await this.save(paths, id, st);
        await this.removeDir(paths, bad.dir).catch(() => undefined);
      }
      return false;
    });
    if (intact) return { action: "none" };
    await this.obtain(id, { ...o, force: true, userInitiated: true }, false);
    return { action: "reinstalled" };
  }

  private lockOn(file: string, signal: AbortSignal, timeoutMs = this.deps.lockTimeoutMs ?? 120_000): Promise<Lock> {
    return acquireLock(file, { signal, timeoutMs }, this.lockDeps);
  }

  private async withLock<T>(paths: AssetPaths, signal: AbortSignal, fn: () => Promise<T>, timeoutMs?: number): Promise<T> {
    const lock = await this.lockOn(paths.lock, signal, timeoutMs);
    try {
      return await fn();
    } finally {
      await lock.release();
    }
  }

  /**
   * Changes the stored state: `fn` gets it as it is now, under the state lock. An installer keeps no copy across its long steps, because
   * cleanups and leases of other windows go on meanwhile.
   */
  private mutate<T>(paths: AssetPaths, id: string, signal: AbortSignal, fn: (st: StoredState) => Promise<T>): Promise<T> {
    return this.withLock(paths, signal, async () => {
      const st = await this.loadState(paths);
      const out = await fn(st);
      await this.save(paths, id, st);
      return out;
    });
  }

  /** Stores what a lookup learned (`from`) in the current state. */
  private keepLookup(paths: AssetPaths, id: string, signal: AbortSignal, from: StoredState): Promise<void> {
    return this.mutate(paths, id, signal, async (st) => {
      if (from.cache) st.cache = from.cache;
      if (from.lastCheckedAt !== undefined) st.lastCheckedAt = from.lastCheckedAt;
    });
  }

  /** Removes superseded installs that nothing is using, and stale scratch space. */
  async cleanup(id?: string, o: { signal?: AbortSignal; lockTimeoutMs?: number } = {}): Promise<CleanupReport> {
    const report: CleanupReport = { removed: [], freedBytes: 0, keptBytes: 0, warnings: [] };
    for (const d of id === undefined ? [...this.defs.values()] : [this.def(id)]) {
      const paths = this.paths(d.id);
      const signal = o.signal ?? new AbortController().signal;
      await this.prepare(paths);
      // A running installer owns the scratch space; it swept it when it started.
      const installer = await this.lockOn(paths.installLock, signal, 0).catch((e: unknown) => {
        if (isAssetError(e) && e.code === "busy") return undefined;
        throw e;
      });
      if (installer) await this.sweepScratch(paths).finally(() => installer.release());
      await this.withLock(paths, signal, async () => this.gc(paths, d.id, await this.loadState(paths), report), o.lockTimeoutMs);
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
   * One sweep of every asset: stale scratch space and superseded versions nothing uses go (a busy lock or a running program leaves them
   * for the next run), then every installed `latest` asset is brought up to date. Runs on the timer, so neither depends on someone
   * installing or asking. Never throws.
   */
  async sweepAll(): Promise<void> {
    if (this.disposed || this.sweeping) return;
    this.sweeping = true;
    try {
      for (const d of this.defs.values()) await this.cleanup(d.id, { lockTimeoutMs: SWEEP_LOCK_MS }).catch(() => undefined);
    } finally {
      this.sweeping = false;
    }
    await Promise.all([...this.defs.keys()].map((id) => this.update(id)));
  }

  /** `ensure` for an asset this manager installed before; it asks the network only once the check interval has passed. */
  private async update(id: string): Promise<void> {
    try {
      if (this.disposed || this.def(id).channel !== "latest" || this.deps.allowNetwork?.() === false || this.deps.autoUpdate?.(id) === false) return;
      const raw = await readJson(this.paths(id).state);
      if (raw === undefined || raw === null || parseState(raw)?.active === undefined) return;
      await this.ensure(id);
    } catch {
      // recorded in the asset's status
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
    return (this.host ??= (this.deps.host ?? detectHost)());
  }

  /** The builds to try here, the one that worked last time (as `st` remembers it) first. */
  private builds(def: AssetDefinition, st?: StoredState): AssetVariant[] {
    const host = this.hostFacts();
    const key = targetKey(host);
    return variantsFor(def, host, key === undefined ? undefined : st?.preferredVariant?.[key]);
  }

  private async prepare(paths: AssetPaths): Promise<void> {
    await ensurePrivateDir(paths.root);
    await ensurePrivateDir(paths.dir);
  }

  private async obtain(id: string, o: EnsureOptions, replace: boolean): Promise<Resolved> {
    const def = this.def(id);
    if (this.disposed) throw cancelled();
    const channel = o.channel ?? def.channel;
    try {
      this.builds(def);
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
    const start = (signal: AbortSignal): Promise<Resolved> => this.install(def, channel, signal, o.force === true, replace);
    if (usable && o.lease === true && !replace && o.force !== true && o.userInitiated !== true) {
      // A program about to start does not wait for a download it can do without.
      if (!this.ops.has(id)) void this.join(id, undefined, `Installing ${id}`, start).catch(() => this.postpone(id));
      return { ref: usable, stale: true };
    }
    return this.join(id, o.signal, `Installing ${id}`, start);
  }

  /** A background update failed or was cancelled: the next kernel start does not begin it all over. */
  private postpone(id: string): void {
    const rt = this.runtime.get(id);
    if (rt) rt.retryNotBefore = Math.max(rt.retryNotBefore ?? 0, this.now() + RETRY_LATER_MS);
  }

  private async join(id: string, caller: AbortSignal | undefined, summary: string, start: (signal: AbortSignal) => Promise<Resolved>): Promise<Resolved> {
    let op = this.ops.get(id);
    // An aborted install only tidies up. A call that comes now was not aborted, so it waits for the end of that one and starts its own.
    while (op?.ctl.signal.aborted) {
      await ended(op.promise, caller);
      op = this.ops.get(id);
    }
    if (this.disposed) throw cancelled();
    if (!op) {
      const ctl = new AbortController();
      const created: Op = { ctl, waiters: 0, startedAt: this.now(), updatedAt: this.now(), summary, discard: false, promise: undefined as unknown as Promise<Resolved> };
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

  private async install(def: AssetDefinition, channel: AssetChannel, signal: AbortSignal, force: boolean, replace: boolean): Promise<Resolved> {
    const id = def.id;
    const paths = this.paths(id);
    /** Set when GitHub could not be asked: nobody asks again before that time. */
    let unreachable: Pick<Runtime, "offline" | "retryNotBefore"> = {};
    this.set(id, { state: "resolving", progress: { phase: "resolving", receivedBytes: 0 } });
    try {
      const lock = await this.lockOn(paths.installLock, signal);
      try {
        const st = await this.loadState(paths);
        this.snapshot(id, st);
        await this.sweepScratch(paths);
        // another window may have finished the same work while this one waited for the lock
        if (!replace) {
          const fast = await this.fast(def, channel, st, force, paths);
          if (fast) { this.set(id, { state: "ready" }); return { ref: fast, stale: false }; }
        }
        const variants = this.builds(def, st);
        if (channel === "pinned") {
          // A pinned version may be older than what the last check of `latest` found, so that check does not vouch for it: `latest` asks again.
          delete st.lastCheckedAt;
          await this.mutate(paths, id, signal, async (cur) => { delete cur.lastCheckedAt; });
        }
        let release: ResolvedRelease;
        try {
          if (channel === "pinned" && !replace) {
            const have = st.installs.find((r) => r.tag === def.releaseTag);
            if (have && (await this.activate(paths, id, signal, have))) {
              this.set(id, { state: "ready" });
              return { ref: have, stale: false };
            }
          }
          release = await this.lookup(def, channel, st, force, signal);
        } catch (e) {
          // Whatever kept GitHub from naming a release (offline, a proxy's page, a bad release), it says nothing about the installed version.
          const usable = isAssetError(e) && e.code !== "cancelled" ? await this.usableInstalled(def, channel, st, paths) : undefined;
          if (usable && isAssetError(e)) {
            const retryAtMs = e.retryAtMs ?? this.now() + RETRY_LATER_MS;
            if (st.active?.dir !== usable.dir) await this.activate(paths, id, signal, usable);
            this.set(id, { state: "ready", offline: true, error: { code: e.code, message: e.message, retryAtMs }, retryNotBefore: retryAtMs });
            return { ref: usable, stale: true };
          }
          if (isUnavailable(e) && isAssetError(e)) unreachable = { offline: true, retryNotBefore: e.retryAtMs ?? this.now() + 60_000 };
          throw e;
        }
        await this.keepLookup(paths, id, signal, st);
        // A publisher's "latest" can move back (a release marked prerelease again). An update never does: an older program may refuse
        // what a newer one wrote (a browser profile), and the newer install would be deleted. Reinstall still takes what is published.
        if (channel === "latest" && !replace && st.active && movesBack(def, release, variants, st.active) && (await this.quickOk(paths, st.active))) {
          this.set(id, { state: "ready", offline: false });
          return { ref: st.active, stale: false };
        }
        if (channel === "compatible" && def.compatibleRange !== undefined && !satisfies(release.version, def.compatibleRange)) {
          const fit = await this.usableInstalled(def, channel, st, paths);
          if (fit && (await this.activate(paths, id, signal, fit))) {
            this.set(id, { state: "ready" });
            return { ref: fit, stale: false };
          }
          throw new AssetError("incompatible", `the newest release (${release.version}) is outside the supported range`);
        }
        let firstError: unknown;
        for (const [i, v] of variants.entries()) {
          try {
            const ref = await this.installVariant(def, paths, release, v, signal, replace);
            this.set(id, { state: "ready", offline: false });
            await this.withLock(paths, signal, async () => this.gc(paths, id, await this.loadState(paths), { removed: [], freedBytes: 0, keptBytes: 0, warnings: [] })).catch(() => undefined);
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
    } catch (raw) {
      const e = isAssetError(raw) ? raw : (storageError(raw) ?? raw);
      const error = isAssetError(e) ? { code: e.code, message: e.message, ...(e.retryAtMs === undefined ? {} : { retryAtMs: e.retryAtMs }) } : { code: "storage" as const, message: "the installation failed unexpectedly" };
      // The installed version is as good as before; only what was tried now went wrong.
      if (await this.works(paths, await this.loadState(paths))) this.set(id, { state: "ready", error, ...unreachable });
      else if (error.code === "cancelled") this.set(id, { state: "cancelled" });
      else this.set(id, { state: "failed", error, ...unreachable });
      throw e;
    }
  }

  /** Whether the version in use is intact. */
  private async works(paths: AssetPaths, st: StoredState): Promise<boolean> {
    return st.active !== undefined && (await this.quickOk(paths, st.active));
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
    if (cached && st.cache && !force && this.now() - st.cache.fetchedAt < def.updateCheckIntervalMs && this.now() >= st.cache.fetchedAt) {
      st.lastCheckedAt = st.cache.fetchedAt;
      return cached;
    }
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

  private async installVariant(def: AssetDefinition, paths: AssetPaths, release: ResolvedRelease, v: AssetVariant, signal: AbortSignal, replace: boolean): Promise<InstallRef> {
    const id = def.id;
    const { asset, version } = chooseAsset(release, v.assetName);
    const executable = v.executable.replace("{minor}", version.split(".").slice(0, 2).join("."));
    const digest = requireDigest(asset);
    if (asset.size > def.maxArchiveBytes) throw new AssetError("too_large", "the archive is larger than this asset allows");
    const dir = `${version}/${v.target}/${digest}`;
    const existing = replace ? undefined : (await this.loadState(paths)).installs.find((r) => r.dir === dir);
    if (existing && (await this.activate(paths, id, signal, existing, true))) return existing;
    await this.withLock(paths, signal, () => this.checkReplaceable(paths, dir));
    await ensurePrivateDir(paths.staging);
    const stage = path.join(paths.staging, randomBytes(8).toString("hex"));
    await mkdir(stage, { mode: 0o700 });
    let archive = path.join(stage, "archive");
    const tree = path.join(stage, "tree");
    const tar = asset.name.endsWith(".tar.gz");
    try {
      const cacheFile = this.deps.archiveCache === undefined ? undefined : path.join(this.deps.archiveCache, `${digest}${tar ? ".tar.gz" : ".zip"}`);
      const fromCache = cacheFile === undefined ? undefined : await this.takeCached(cacheFile, archive, digest, asset.size);
      if (fromCache === undefined) archive = await this.download(def, paths, asset, digest, signal);
      else this.set(id, { state: "verifying", progress: { phase: "verifying", receivedBytes: fromCache.bytes, totalBytes: fromCache.bytes } });
      if (cacheFile !== undefined && fromCache === undefined) await this.storeCached(archive, cacheFile);
      this.set(id, { state: "extracting", progress: { phase: "extracting", receivedBytes: 0 } });
      const options = {
        limits: { maxEntries: def.maxEntries, maxEntryBytes: def.maxEntryBytes ?? def.maxExtractedBytes, maxTotalBytes: def.maxExtractedBytes, maxPathLength: 200, maxDepth: def.maxDepth ?? 8, maxRatio: 200 },
        root: v.root,
        executables: new Set([executable]),
        keepExecutableBit: def.preserveExecutableBits === true,
        signal,
        onProgress: (written: number, total: number) => this.progress(id, { phase: "extracting", receivedBytes: written, totalBytes: total }),
      };
      const extracted = await (tar
        ? extractTarGz(archive, tree, { ...options, caseSensitive: process.platform === "linux", symlinks: process.platform !== "win32" })
        : extractZip(archive, tree, options)
      ).catch(async (e: unknown) => {
        if (!this.continuable(id, e)) await rm(archive, { force: true });
        throw e;
      });
      await rm(archive, { force: true });
      const exe = path.join(tree, ...executable.split("/"));
      const est = await lstat(exe).catch(() => undefined);
      if (!est?.isFile()) throw new AssetError("unsafe_archive", "the archive does not contain the expected program");
      if (def.smokeTest !== undefined) {
        this.set(id, { state: "smokeTesting", progress: { phase: "smokeTesting", receivedBytes: 0 } });
        await smokeTestFor(def.smokeTest, this.deps.smokeTests ?? SMOKE_TESTS)({ executable: exe, version, signal });
      }
      const ref: InstallRef = { version, tag: release.tag, releaseId: release.id, target: v.target, digest, assetName: asset.name, installedAt: this.now(), dir, executable, executableSize: est.size, executableSha256: await sha256File(exe), installBytes: extracted.totalBytes };
      await writeFile(path.join(tree, INSTALL_MARKER), JSON.stringify(ref), { mode: 0o600 });
      const final = paths.install(ref);
      await this.mutate(paths, id, signal, async (st) => {
        if (await exists(final)) {
          if ((await this.leased(paths)).has(dir)) throw new AssetError("in_use", RUNNING);
          await this.removeDir(paths, dir).catch((e: unknown) => {
            throw isBusy(e) ? new AssetError("in_use", RUNNING, { cause: e }) : e;
          });
        }
        await ensurePrivateDir(path.dirname(final));
        await whileBusy(() => rename(tree, final));
        this.set(id, { state: "installed", progress: { phase: "smokeTesting", receivedBytes: 0 } });
        this.publish(st, ref);
      });
      return ref;
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * The verified archive of `asset`. What arrives is kept under its digest when the transfer is interrupted, also by this window closing,
   * and the next install continues from there. The digest covers the whole file, so a kept part that turns out wrong only costs a restart.
   */
  private async download(def: AssetDefinition, paths: AssetPaths, asset: ResolvedRelease["assets"][number], digest: string, signal: AbortSignal): Promise<string> {
    const id = def.id;
    await ensurePrivateDir(paths.downloads);
    const name = `${digest}.partial`;
    const file = path.join(paths.downloads, name);
    // a kept download of another archive will not be continued any more
    for (const n of await readdir(paths.downloads)) if (n !== name) await rm(path.join(paths.downloads, n), { force: true });
    let kept = (await stat(file).catch(() => undefined))?.size ?? 0;
    await this.checkSpace(paths, asset.size - kept + asset.size * (def.unpackRatio ?? 1));
    for (;;) {
      let received = kept;
      let best = kept;
      const advanced = (): boolean => {
        const further = received > best;
        best = Math.max(best, received);
        return further;
      };
      const onProgress = (n: number, total: number | undefined): void => {
        received = n;
        this.progress(id, { phase: "downloading", receivedBytes: n, ...(total === undefined ? {} : { totalBytes: total }) });
      };
      this.set(id, { state: "downloading", progress: { phase: "downloading", receivedBytes: kept, totalBytes: asset.size } });
      try {
        const got = await this.dlGate.run(() => withRetry(() => downloadToFile(asset.url, file, this.dl, signal, { maxBytes: def.maxArchiveBytes, expectedSize: asset.size, resume: true, onProgress }), this.retry, signal, advanced), signal);
        this.set(id, { state: "verifying", progress: { phase: "verifying", receivedBytes: got.bytes, totalBytes: got.bytes } });
        if (!digestsEqual(digest, got.sha256)) throw new AssetError("digest_mismatch", "the downloaded file does not match the SHA-256 GitHub published for it");
        return file;
      } catch (e) {
        const keep = this.continuable(id, e);
        if (!keep) await rm(file, { force: true });
        if (keep || kept === 0 || signal.aborted) throw e;
        kept = 0; // the part an earlier run left did not fit: once more from the beginning
      }
    }
  }

  /** Refuses an install whose archive and unpacked files (`need` bytes, estimated low) cannot fit, before anything is downloaded. */
  private async checkSpace(paths: AssetPaths, need: number): Promise<void> {
    const free = await (this.deps.freeBytes ?? freeBytes)(paths.dir);
    if (free !== undefined && free < need) throw new AssetError("storage", `there is not enough free disk space: the download and the unpacked program need about ${gb(need)}, and ${gb(free)} is free`);
  }

  /** Whether a later run may go on with the archive after this failure. */
  private continuable(id: string, e: unknown): boolean {
    return isAssetError(e) && (e.code === "cancelled" ? this.ops.get(id)?.discard !== true : e.retryable);
  }

  /**
   * Refuses, before anything is downloaded, to replace a version something is running: one with a lease, or one Windows does not let
   * go of (the gateway runs the browser without a lease). The only way to find out the latter is to move the directory; it goes right back.
   */
  private async checkReplaceable(paths: AssetPaths, dir: string): Promise<void> {
    const final = paths.install({ dir });
    if (!(await exists(final))) return;
    if ((await this.leased(paths)).has(dir)) throw new AssetError("in_use", RUNNING);
    if (process.platform !== "win32") return;
    await ensurePrivateDir(paths.trash);
    const aside = path.join(paths.trash, randomBytes(6).toString("hex"));
    try {
      await whileBusy(() => rename(final, aside));
    } catch (e) {
      throw isBusy(e) ? new AssetError("in_use", RUNNING, { cause: e }) : e;
    }
    await whileBusy(() => rename(aside, final));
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

  /** Makes an installed version the active one, or answers false when it is gone or damaged by now. `checked`: it is what a lookup just named. */
  private activate(paths: AssetPaths, id: string, signal: AbortSignal, ref: InstallRef, checked = false): Promise<boolean> {
    return this.mutate(paths, id, signal, async (st) => {
      if (!st.installs.some((r) => r.dir === ref.dir) || !(await this.quickOk(paths, ref))) return false;
      if (checked) this.publish(st, ref);
      else st.active = ref;
      return true;
    });
  }

  private publish(st: StoredState, ref: InstallRef): void {
    const hostKey = targetKey(this.hostFacts());
    st.installs = [...st.installs.filter((r) => r.dir !== ref.dir), ref];
    if (hostKey !== undefined) st.preferredVariant = { ...st.preferredVariant, [hostKey]: ref.target };
    st.active = ref;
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
    const parsed = parseState(raw);
    if (parsed) return parsed;
    // only content that was read and makes no sense is damaged; a file that cannot be read right now may be fine
    if (raw !== undefined && raw !== UNREADABLE) await rename(paths.state, `${paths.state}.corrupt-${this.now()}`).catch(() => undefined);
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
    for (const dir of await this.installDirs(paths)) {
      const ref = parseRef(await readJson(path.join(paths.install({ dir }), INSTALL_MARKER)));
      if (ref && ref.dir === dir) out.push(ref);
    }
    return out;
  }

  /** Every `<version>/<target>/<digest>` directory on disk, whether the state knows it or not. */
  private async installDirs(paths: AssetPaths): Promise<string[]> {
    const ls = (d: string): Promise<string[]> => readdir(d).catch(() => []);
    const out: string[] = [];
    for (const ver of await ls(paths.dir)) {
      if (ver.startsWith(".") || ver.startsWith("state.json")) continue;
      for (const target of await ls(path.join(paths.dir, ver))) {
        for (const digest of await ls(path.join(paths.dir, ver, target))) out.push(`${ver}/${target}/${digest}`);
      }
    }
    return out;
  }

  private async save(paths: AssetPaths, id: string, st: StoredState): Promise<void> {
    await writeJsonAtomic(paths.state, st);
    this.snapshot(id, st);
  }

  /** Under the install lock nothing here belongs to a live installer: leftovers of crashed runs and downloads nobody continued are removed. */
  private async sweepScratch(paths: AssetPaths): Promise<void> {
    await rm(paths.staging, { recursive: true, force: true }).catch(() => undefined);
    for (const n of await readdir(paths.downloads).catch(() => [])) {
      const file = path.join(paths.downloads, n);
      const at = (await stat(file).catch(() => undefined))?.mtimeMs;
      if (at !== undefined && Date.now() - at > KEEP_DOWNLOAD_MS) await rm(file, { force: true }).catch(() => undefined);
    }
  }

  private async removeDir(paths: AssetPaths, dir: string): Promise<void> {
    await ensurePrivateDir(paths.trash);
    const aside = path.join(paths.trash, randomBytes(6).toString("hex"));
    await whileBusy(() => rename(paths.install({ dir }), aside));
    // The version is out of the install path now; what cannot be deleted yet is left in the trash and swept with the next cleanup.
    await rm(aside, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => undefined);
    // the `<version>/<target>` directories above it, when that was their last install (`rmdir` refuses a directory that is not empty)
    const target = path.dirname(paths.install({ dir }));
    await rmdir(target).then(() => rmdir(path.dirname(target))).catch(() => undefined);
  }

  /** The versions (by `dir`) a live process holds. */
  private leased(paths: AssetPaths): Promise<Set<string>> {
    return readLeases(paths, (r) => this.leaseLive(r.pid, r.host), this.staleLeases);
  }

  private leaseLive(pid: number, host: string): boolean {
    if (this.deps.isLeaseLive) return this.deps.isLeaseLive(pid, host);
    return host !== hostName() || this.lockDeps.isAlive(pid);
  }

  /** Only the active version is kept; a superseded one stays while a live lease holds it or its grace period lasts. Runs under the state lock. */
  private async gc(paths: AssetPaths, id: string, st: StoredState, report: CleanupReport): Promise<void> {
    await rm(paths.trash, { recursive: true, force: true }).catch(() => undefined);
    const leased = await this.leased(paths);
    await this.dropUnrecorded(paths, st, leased, report);
    const active = st.active;
    if (!active) return;
    const grace = this.defs.get(id)?.supersededGraceMs;
    const recent = grace !== undefined && this.hostFacts().platform !== "win32" && this.now() - active.installedAt < grace;
    let kept = await dirSize(paths.install(active));
    for (const r of st.installs.filter((x) => x.dir !== active.dir)) {
      const s = await dirSize(paths.install(r));
      if (recent || leased.has(r.dir)) {
        kept += s;
        if (!recent) report.warnings.push(`${r.version} (${r.target}) is in use and was kept`);
        continue;
      }
      try {
        await this.deps.faults?.beforeRemove?.(r.dir);
        await this.removeDir(paths, r.dir);
        st.installs = st.installs.filter((x) => x.dir !== r.dir);
        report.removed.push(`${r.version} ${r.target}`);
        report.freedBytes += s;
      } catch {
        kept += s;
        report.warnings.push(`${r.version} (${r.target}) could not be removed (in use?) and was kept`);
      }
    }
    report.keptBytes += kept;
    await this.save(paths, id, st);
  }

  /**
   * Removes what the state does not name: versions whose publishing was cut off before it was recorded, half-written states, and all but
   * the newest state set aside as damaged. Under the state lock nobody is in the middle of creating any of them.
   */
  private async dropUnrecorded(paths: AssetPaths, st: StoredState, leased: ReadonlySet<string>, report: CleanupReport): Promise<void> {
    const known = new Set([...st.installs, ...(st.active ? [st.active] : [])].map((r) => r.dir));
    for (const dir of await this.installDirs(paths)) {
      if (known.has(dir) || leased.has(dir)) continue;
      const [version, target] = dir.split("/");
      const size = await dirSize(paths.install({ dir }));
      try {
        await this.removeDir(paths, dir);
        report.removed.push(`${version} ${target}`);
        report.freedBytes += size;
      } catch {
        report.keptBytes += size;
        report.warnings.push(`${version} (${target}) could not be removed (in use?) and was kept`);
      }
    }
    const names = await readdir(paths.dir).catch(() => []);
    // the name ends in the time (13 digits), so the last one is the newest
    const corrupt = names.filter((n) => STATE_CORRUPT.test(n)).sort();
    for (const n of [...names.filter((x) => STATE_TMP.test(x)), ...corrupt.slice(0, -1)]) await rm(path.join(paths.dir, n), { force: true }).catch(() => undefined);
  }

  // ---- handles, status ---------------------------------------------------------------------------------------------

  private async handle(def: AssetDefinition, ref: InstallRef, stale: boolean, o: EnsureOptions): Promise<AssetHandle> {
    const paths = this.paths(def.id);
    const provenance = provenanceOf(def, ref, stale);
    const out: AssetHandle = { path: paths.executable(ref), version: ref.version, tag: ref.tag, digest: ref.digest, provenance };
    if (o.lease === true) {
      // A lease and the collector share the state lock: either the lease is on disk before a cleanup looks, so the cleanup keeps
      // the version, or the cleanup finished first and the check below sees the version gone. There is no window in between.
      await this.deps.faults?.beforeLease?.(ref.dir);
      out.lease = await this.withLock(paths, o.signal ?? new AbortController().signal, async (): Promise<AssetLease> => {
        const st = await this.loadState(paths);
        const known = st.installs.some((r) => r.dir === ref.dir) && (await this.quickOk(paths, ref));
        if (!known) throw new AssetError("not_installed", "the version was removed while it was being selected; try again");
        const { file } = await writeLease(paths, { pid: this.lockDeps.pid, host: this.lockDeps.host, dir: ref.dir });
        const beating = heartbeat(file, LEASE_HEARTBEAT_MS, () => Promise.resolve(true));
        return { release: () => beating.stop().then(() => rm(file, { force: true })) };
      });
    }
    return out;
  }

  private snapshot(id: string, st: StoredState): void {
    const rt = this.runtime.get(id) ?? { state: "missing" as AssetState };
    // Another version is in use by now (another window may have installed it): what went wrong before it is history.
    if (st.active && st.active.dir !== rt.snapshot?.active?.dir) {
      delete rt.error;
      delete rt.offline;
      delete rt.retryNotBefore;
    }
    rt.snapshot = { ...(st.active ? { active: st.active } : {}), installs: st.installs, ...(st.lastCheckedAt === undefined ? {} : { lastCheckedAt: st.lastCheckedAt }) };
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
    if (op) op.updatedAt = at;
    // A chunk arrives thousands of times a second; the first and the last one of a phase are always told.
    if (rt.told?.phase === p.phase && at - rt.told.at < PROGRESS_MS && at >= rt.told.at && p.receivedBytes !== p.totalBytes) return;
    rt.told = { phase: p.phase, at };
    this.emit(id);
  }

  private set(id: string, patch: Partial<Runtime> & { state: AssetState }): void {
    const cur = this.runtime.get(id) ?? { state: "missing" as AssetState };
    const next: Runtime = { ...cur, ...patch };
    if (patch.progress === undefined) delete next.progress;
    if (patch.progress?.phase !== "downloading") delete next.speed;
    delete next.told;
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

const exists = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false);

/** Resolves when `p` has ended, however it ended; rejects as soon as `caller` gives up. */
function ended(p: Promise<unknown>, caller: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (caller?.aborted) return reject(cancelled());
    const onAbort = (): void => reject(cancelled());
    caller?.addEventListener("abort", onAbort, { once: true });
    const done = (): void => {
      caller?.removeEventListener("abort", onAbort);
      resolve();
    };
    p.then(done, done);
  });
}

/**
 * Whether installing `release` would replace `active` with something older: an older program, or the same one from an older release. The
 * two versions differ for a release that carries several programs (Python). A release without a build for this host is not "older".
 */
function movesBack(def: AssetDefinition, release: ResolvedRelease, variants: readonly AssetVariant[], active: InstallRef): boolean {
  const [build] = variants;
  let offered: string;
  try {
    offered = chooseAsset(release, build!.assetName).version;
  } catch {
    return false;
  }
  const order = compareVersions(offered, active.version);
  return order < 0 || (order === 0 && compareVersions(release.version, def.source.tagPattern.exec(active.tag)?.[1] ?? release.version) < 0);
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const c of createReadStream(file)) h.update(c as Buffer);
  return h.digest("hex");
}
