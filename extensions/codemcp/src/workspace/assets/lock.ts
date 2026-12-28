import { randomBytes } from "node:crypto";
import { open, readFile, stat, unlink, utimes } from "node:fs/promises";
import * as os from "node:os";
import { AssetError, cancelled } from "./errors.js";
import { sleepMs } from "./net.js";
import { whileBusy } from "./store.js";

interface LockRecord {
  pid: number;
  host: string;
  nonce: string;
  startedAt: number;
}

export interface LockDeps {
  pid: number;
  host: string;
  now: () => number;
  isAlive: (pid: number) => boolean;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  random: () => number;
}

export const defaultLockDeps = (): LockDeps => ({
  pid: process.pid,
  host: os.hostname(),
  now: Date.now,
  isAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      // EPERM: the process exists but belongs to someone else
      return (e as NodeJS.ErrnoException).code !== "ESRCH";
    }
  },
  sleep: sleepMs,
  random: Math.random,
});

export interface Lock {
  release(): Promise<void>;
}

/** A lock file with no readable owner is a creator that crashed between create and write: older than this it is dead. */
const UNOWNED_GRACE_MS = 10_000;
/** The break mutex is held for microseconds; one older than this was left by a process that died inside it. */
const BREAK_STALE_MS = 30_000;
/** A holder renews its lock file's modification time this often. */
const HEARTBEAT_MS = 10_000;
/** A lock not renewed for this long is suspected dead ... */
const STALE_MS = 3 * 60_000;
/** ... and is dead when a waiter that was itself running saw no renewal for this long. A computer that wakes up finds every lock old. */
const CONFIRM_MS = 3 * HEARTBEAT_MS;

/** Renews `file` while `mine` says it is still ours. `stop` resolves once no renewal can touch the file any more. */
export function heartbeat(file: string, everyMs: number, mine: () => Promise<boolean>): { stop(): Promise<void> } {
  let beat: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    beat = beat.then(async () => {
      if (!(await mine())) return clearInterval(timer);
      const now = new Date();
      await utimes(file, now, now);
    }).catch(() => undefined);
  }, everyMs).unref();
  return { stop: () => { clearInterval(timer); return beat; } };
}

async function readRecord(file: string): Promise<LockRecord | "unreadable" | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return "unreadable";
  }
  try {
    const v = JSON.parse(text) as Partial<LockRecord>;
    if (typeof v.pid === "number" && typeof v.host === "string" && typeof v.nonce === "string" && typeof v.startedAt === "number") return { pid: v.pid, host: v.host, nonce: v.nonce, startedAt: v.startedAt };
  } catch {
    // falls through
  }
  return "unreadable";
}

async function tryCreate(file: string, rec: LockRecord): Promise<boolean> {
  let fh;
  try {
    fh = await open(file, "wx", 0o600);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    // Windows answers EPERM/EBUSY/EACCES for a path whose previous file another process just deleted (delete pending): the same
    // "taken, try again" as EEXIST. Persistent denial still ends in the caller's wait deadline.
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) return false;
    throw new AssetError("storage", "the asset lock could not be created", { cause: e });
  }
  try {
    await fh.writeFile(JSON.stringify(rec));
  } finally {
    await fh.close();
  }
  return true;
}

/**
 * Removes `file` only when its owner is dead: a record naming a process on THIS host that no longer exists, a file nobody ever
 * finished writing, or (`abandoned`) a lock its holder stopped renewing. The last one covers what a pid cannot: a pid the system
 * gave to another process, and a host name that will not come back. A holder that renews is never displaced, however long it holds
 * the lock. Breakers serialise on `file.break`, and re-read the record under it, so a lock that was re-acquired in between is never
 * removed.
 */
async function breakIfDead(file: string, seen: LockRecord | "unreadable", abandoned: boolean, d: LockDeps): Promise<boolean> {
  const mutex = `${file}.break`;
  const mine: LockRecord = { pid: d.pid, host: d.host, nonce: randomBytes(8).toString("hex"), startedAt: d.now() };
  if (!(await tryCreate(mutex, mine))) {
    const age = await stat(mutex).then((s) => d.now() - s.mtimeMs, () => undefined);
    if (age !== undefined && age > BREAK_STALE_MS) await unlink(mutex).catch(() => undefined);
    return false;
  }
  try {
    const now = await readRecord(file);
    if (now === undefined) return true;
    if (typeof seen === "string" ? now !== "unreadable" : now === "unreadable" || now.nonce !== seen.nonce) return false;
    if (now === "unreadable") {
      const age = await stat(file).then((s) => d.now() - s.mtimeMs, () => 0);
      if (age < UNOWNED_GRACE_MS) return false;
    } else if (now.host !== d.host || d.isAlive(now.pid)) {
      const age = abandoned ? await stat(file).then((s) => d.now() - s.mtimeMs, () => 0) : 0;
      if (age < STALE_MS) return false;
    }
    await unlink(file).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    return true;
  } finally {
    await unlink(mutex).catch(() => undefined);
  }
}

/** Takes the cross-process lock `file`, waiting (cancellably) until the holder releases it or is proven dead. */
export async function acquireLock(file: string, opts: { signal: AbortSignal; timeoutMs: number; pollMs?: number }, deps: LockDeps = defaultLockDeps()): Promise<Lock> {
  const rec: LockRecord = { pid: deps.pid, host: deps.host, nonce: randomBytes(12).toString("hex"), startedAt: deps.now() };
  const deadline = deps.now() + opts.timeoutMs;
  const poll = opts.pollMs ?? 150;
  // The lock as last seen, and how long this process has watched it unchanged. The time is added up from the waits themselves: the
  // clock also moves while the computer sleeps, when no holder can renew anything.
  let watched = { key: "", ms: 0 };
  for (;;) {
    if (opts.signal.aborted) throw cancelled();
    if (await tryCreate(file, rec)) {
      const mine = async (): Promise<boolean> => {
        const cur = await readRecord(file);
        return cur !== undefined && cur !== "unreadable" && cur.nonce === rec.nonce;
      };
      const beating = heartbeat(file, HEARTBEAT_MS, mine);
      return {
        release: async () => {
          await beating.stop();
          if (await mine()) await whileBusy(() => unlink(file)).catch(() => undefined);
        },
      };
    }
    const seen = await readRecord(file);
    const mtime = await stat(file).then((s) => s.mtimeMs, () => undefined);
    const key = seen === undefined || seen === "unreadable" ? "" : `${seen.nonce}:${mtime}`;
    if (key !== watched.key) watched = { key, ms: 0 };
    const abandoned = key !== "" && mtime !== undefined && watched.ms >= CONFIRM_MS;
    if (seen !== undefined && (await breakIfDead(file, seen, abandoned, deps))) continue;
    if (deps.now() >= deadline) throw new AssetError("busy", "another CodeMCP window is still installing this asset", { retryable: true });
    const wait = poll + Math.floor(deps.random() * poll);
    await deps.sleep(wait, opts.signal);
    watched.ms += wait;
  }
}
