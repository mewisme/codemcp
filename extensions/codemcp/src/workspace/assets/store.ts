import { randomBytes } from "node:crypto";
import { mkdir, lstat, open, readdir, readFile, rename, rm, stat, chmod, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AssetError } from "./errors.js";
import type { InstallRef } from "./types.js";

/** What a cached `latest` lookup keeps (the validated, minimal release; re-validated when read). */
export interface CachedRelease {
  etag: string;
  fetchedAt: number;
  release: unknown;
}

export interface StoredState {
  schema: 1;
  active?: InstallRef;
  installs: InstallRef[];
  /** When GitHub was last asked (or answered 304) for the `latest` channel. */
  lastCheckedAt?: number;
  cache?: CachedRelease;
  /** Per host target: the build that passed its smoke test last time. */
  preferredVariant?: Record<string, string>;
}

export const emptyState = (): StoredState => ({ schema: 1, installs: [] });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const SAFE_REL = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._ -]+)*$/;

export function parseRef(v: unknown): InstallRef | undefined {
  if (!isObj(v)) return undefined;
  const s = (k: string): string | undefined => (typeof v[k] === "string" ? (v[k] as string) : undefined);
  const n = (k: string): number | undefined => (typeof v[k] === "number" && Number.isFinite(v[k]) ? (v[k] as number) : undefined);
  const version = s("version"), tag = s("tag"), target = s("target"), digest = s("digest"), assetName = s("assetName"), dir = s("dir"), executable = s("executable"), sha = s("executableSha256");
  const releaseId = n("releaseId"), installedAt = n("installedAt"), size = n("executableSize");
  if (!version || !tag || !target || !digest || !assetName || !dir || !executable || !sha || releaseId === undefined || installedAt === undefined || size === undefined) return undefined;
  if (!SAFE_REL.test(dir) || dir.split("/").includes("..") || !SAFE_REL.test(executable) || executable.split("/").includes("..") || !/^[0-9a-f]{64}$/.test(digest)) return undefined;
  const bytes = n("installBytes");
  return { version, tag, releaseId, target, digest, assetName, installedAt, dir, executable, executableSize: size, executableSha256: sha, ...(bytes !== undefined && bytes >= 0 ? { installBytes: bytes } : {}) };
}

export function parseState(v: unknown): StoredState | undefined {
  if (!isObj(v) || v["schema"] !== 1) return undefined;
  const installs = (Array.isArray(v["installs"]) ? v["installs"] : []).map(parseRef).filter((r): r is InstallRef => r !== undefined);
  const out: StoredState = { schema: 1, installs };
  const active = parseRef(v["active"]);
  if (active) out.active = active;
  if (typeof v["lastCheckedAt"] === "number") out.lastCheckedAt = v["lastCheckedAt"];
  const c = v["cache"];
  if (isObj(c) && typeof c["etag"] === "string" && typeof c["fetchedAt"] === "number" && c["release"] !== undefined) out.cache = { etag: c["etag"], fetchedAt: c["fetchedAt"], release: c["release"] };
  const pv = v["preferredVariant"];
  if (isObj(pv)) out.preferredVariant = Object.fromEntries(Object.entries(pv).filter((e): e is [string, string] => typeof e[1] === "string"));
  return out;
}

const posix = process.platform !== "win32";

/** A directory only this user can use: created 0700; an existing one must be a real directory we own, not group/world-writable. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    if (!st.isDirectory()) throw new AssetError("storage", "the asset storage path is not a directory");
    if (posix) {
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new AssetError("storage", "the asset storage directory belongs to another user");
      if ((st.mode & 0o022) !== 0) await chmod(dir, 0o700);
    }
  } catch (e) {
    if (e instanceof AssetError) throw e;
    throw new AssetError("storage", "the asset storage directory could not be prepared", { cause: e });
  }
}

/** What `readJson` answers for a file that exists but could not be read; its content is unknown, so nobody may treat it as damaged. */
export const UNREADABLE = Symbol("unreadable");

const BUSY: Partial<Record<string, true>> = { EPERM: true, EBUSY: true, EACCES: true };

/** Windows refused a file operation because someone has the file, or something inside the directory, open. */
export const isBusy = (e: unknown): boolean => process.platform === "win32" && BUSY[(e as NodeJS.ErrnoException).code ?? ""] === true;

/**
 * Runs one file operation again while Windows refuses it because someone else has the file or directory open for a moment (a window
 * reading the state, an antivirus scan, an exiting program). Gives up after about 0.8 s; elsewhere these codes are final.
 */
export async function whileBusy<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt > 12 || !isBusy(e)) throw e;
      await new Promise((r) => setTimeout(r, 10 * attempt));
    }
  }
}

/** Write-then-rename so a reader (or a crash) never sees half a file. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const fh = await open(tmp, "wx", 0o600);
  try {
    await fh.writeFile(JSON.stringify(value));
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await whileBusy(() => rename(tmp, file));
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** The parsed file, `undefined` when there is none, `null` when its content is not JSON, `UNREADABLE` when it cannot be read. */
export async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await whileBusy(() => readFile(file, "utf8"));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : UNREADABLE;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else if (e.isFile()) total += (await stat(p).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

export interface LeaseRecord {
  pid: number;
  host: string;
  /** The install directory (relative to the asset directory) being protected. */
  dir: string;
}

export const INSTALL_MARKER = ".codemcp-install.json";

/** The process that holds a lease renews its file this often. */
export const LEASE_HEARTBEAT_MS = 2 * 60_000;
const LEASE_STALE_MS = 10 * 60_000;
/** A lease that looks old is dead only when it is still not renewed this long after it was first seen old (the computer may have slept). */
const LEASE_CONFIRM_MS = 5 * 60_000;

/**
 * Whether a lease that no check of its process could rule out was given up: its process renews it while it lives, so one that stays
 * unrenewed belongs to a pid that now names another program or to a host name that is gone.
 */
export class StaleLeases {
  private readonly suspects = new Map<string, { mtimeMs: number; since: number }>();

  abandoned(file: string, mtimeMs: number): boolean {
    const now = Date.now();
    if (now - mtimeMs < LEASE_STALE_MS) {
      this.suspects.delete(file);
      return false;
    }
    const seen = this.suspects.get(file);
    if (seen?.mtimeMs !== mtimeMs) {
      this.suspects.set(file, { mtimeMs, since: now });
      return false;
    }
    if (now - seen.since < LEASE_CONFIRM_MS) return false;
    this.suspects.delete(file);
    return true;
  }
}

/** Per-asset directory layout. Everything is derived from the asset id (validated by the registry) and an install's relative `dir`. */
export class AssetPaths {
  constructor(readonly root: string, readonly id: string) {}
  get dir(): string { return path.join(this.root, this.id); }
  get state(): string { return path.join(this.dir, "state.json"); }
  /** Guards `state.json`, the published versions, the trash and the leases. Held for moments, never across a request or an extraction. */
  get lock(): string { return path.join(this.dir, ".lock"); }
  /** Held by the one installer of this asset for its whole run; guards the staging area and the kept downloads. Taken before `lock`. */
  get installLock(): string { return path.join(this.dir, ".install.lock"); }
  get staging(): string { return path.join(this.dir, ".staging"); }
  /** Unfinished downloads, each named after the digest of the whole archive. */
  get downloads(): string { return path.join(this.dir, ".downloads"); }
  get trash(): string { return path.join(this.dir, ".trash"); }
  get leases(): string { return path.join(this.dir, ".leases"); }
  install(ref: Pick<InstallRef, "dir">): string { return path.join(this.dir, ...ref.dir.split("/")); }
  executable(ref: Pick<InstallRef, "dir" | "executable">): string { return path.join(this.install(ref), ...ref.executable.split("/")); }
}

export async function writeLease(paths: AssetPaths, rec: LeaseRecord): Promise<{ file: string }> {
  await ensurePrivateDir(paths.leases);
  const file = path.join(paths.leases, `${randomBytes(8).toString("hex")}.json`);
  await writeFile(file, JSON.stringify(rec), { mode: 0o600, flag: "wx" });
  return { file };
}

export async function readLeases(paths: AssetPaths, isLive: (r: LeaseRecord) => boolean, stale: StaleLeases): Promise<Set<string>> {
  const live = new Set<string>();
  let names: string[];
  try {
    names = await readdir(paths.leases);
  } catch {
    return live;
  }
  for (const n of names) {
    const file = path.join(paths.leases, n);
    const v = await readJson(file);
    if (isObj(v) && typeof v["pid"] === "number" && typeof v["host"] === "string" && typeof v["dir"] === "string") {
      const rec: LeaseRecord = { pid: v["pid"], host: v["host"], dir: v["dir"] };
      const mtimeMs = (await stat(file).catch(() => undefined))?.mtimeMs;
      if (mtimeMs === undefined) continue; // released meanwhile
      if (isLive(rec) && !stale.abandoned(file, mtimeMs)) live.add(rec.dir);
      else await rm(file, { force: true });
    } else if (v !== UNREADABLE && Date.now() - ((await stat(file).catch(() => undefined))?.mtimeMs ?? 0) > 10_000) {
      // not a lease record and not being written right now
      await rm(file, { force: true });
    }
  }
  return live;
}

export const hostName = (): string => os.hostname();
