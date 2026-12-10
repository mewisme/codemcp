import { randomBytes } from "node:crypto";
import { open, readFile, stat, unlink } from "node:fs/promises";
import * as os from "node:os";
import { AssetError, cancelled } from "./errors.js";
import { sleepMs } from "./net.js";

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
 * Removes `file` only when its owner is verifiably dead: a record naming a process on THIS host that no longer exists
 * (or a file nobody ever finished writing). A live owner, or one on another host, is never displaced, however long it
 * holds the lock. Breakers serialise on `file.break`, and re-read the record under it, so a lock that was re-acquired
 * in between is never removed.
 */
async function breakIfDead(file: string, seen: LockRecord | "unreadable", d: LockDeps): Promise<boolean> {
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
      return false;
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
  for (;;) {
    if (opts.signal.aborted) throw cancelled();
    if (await tryCreate(file, rec)) {
      return {
        release: async () => {
          const cur = await readRecord(file);
          if (cur !== undefined && cur !== "unreadable" && cur.nonce === rec.nonce) await unlink(file).catch(() => undefined);
        },
      };
    }
    const seen = await readRecord(file);
    if (seen !== undefined && (await breakIfDead(file, seen, deps))) continue;
    if (deps.now() >= deadline) throw new AssetError("busy", "another CodeMCP window is still installing this asset", { retryable: true });
    await deps.sleep(poll + Math.floor(deps.random() * poll), opts.signal);
  }
}
