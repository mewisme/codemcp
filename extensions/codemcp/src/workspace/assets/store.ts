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
  previous?: InstallRef;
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
  const previous = parseRef(v["previous"]);
  if (active) out.active = active;
  if (previous) out.previous = previous;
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
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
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

/** Per-asset directory layout. Everything is derived from the asset id (validated by the registry) and an install's relative `dir`. */
export class AssetPaths {
  constructor(readonly root: string, readonly id: string) {}
  get dir(): string { return path.join(this.root, this.id); }
  get state(): string { return path.join(this.dir, "state.json"); }
  get lock(): string { return path.join(this.dir, ".lock"); }
  get staging(): string { return path.join(this.dir, ".staging"); }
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

export async function readLeases(paths: AssetPaths, isLive: (r: LeaseRecord) => boolean): Promise<Set<string>> {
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
      if (isLive(rec)) live.add(rec.dir);
      else await rm(file, { force: true });
    } else if (Date.now() - ((await stat(file).catch(() => undefined))?.mtimeMs ?? 0) > 10_000) {
      // not a lease record and not being written right now
      await rm(file, { force: true });
    }
  }
  return live;
}

export const hostName = (): string => os.hostname();
