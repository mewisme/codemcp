import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, defaultLockDeps, type LockDeps } from "../src/workspace/assets/lock.js";

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cm-lock-")); file = join(dir, ".lock"); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const sig = new AbortController().signal;
const deps = (o: Partial<LockDeps>): LockDeps => ({ ...defaultLockDeps(), sleep: async () => undefined, ...o });
const record = (pid: number, host: string): void => writeFileSync(file, JSON.stringify({ pid, host, nonce: "n1", startedAt: 1 }));

describe("cross-process lock", () => {
  it("is exclusive and released by its owner only", async () => {
    const a = await acquireLock(file, { signal: sig, timeoutMs: 50 });
    await expect(acquireLock(file, { signal: sig, timeoutMs: 20, pollMs: 1 }, deps({}))).rejects.toMatchObject({ code: "busy" });
    await a.release();
    expect(existsSync(file)).toBe(false);
    const b = await acquireLock(file, { signal: sig, timeoutMs: 50 });
    // a stale handle must not remove someone else's lock
    await a.release();
    expect(existsSync(file)).toBe(true);
    await b.release();
  });

  it("breaks a lock only when its owner on this host is verifiably dead", async () => {
    const me = defaultLockDeps();
    record(424242, me.host);
    await expect(acquireLock(file, { signal: sig, timeoutMs: 20, pollMs: 1 }, deps({ isAlive: () => true }))).rejects.toMatchObject({ code: "busy" });
    expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(424242);
    const l = await acquireLock(file, { signal: sig, timeoutMs: 1000, pollMs: 1 }, deps({ isAlive: () => false }));
    expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
    await l.release();
  });

  it("never breaks a lock held by another host, however old", async () => {
    record(1, "some-other-machine");
    utimesSync(file, 1, 1);
    await expect(acquireLock(file, { signal: sig, timeoutMs: 20, pollMs: 1 }, deps({ isAlive: () => false }))).rejects.toMatchObject({ code: "busy" });
    expect(existsSync(file)).toBe(true);
  });

  it("treats a lock file nobody finished writing as dead only after a grace period", async () => {
    writeFileSync(file, "");
    await expect(acquireLock(file, { signal: sig, timeoutMs: 20, pollMs: 1 }, deps({}))).rejects.toMatchObject({ code: "busy" });
    utimesSync(file, 1, 1);
    const l = await acquireLock(file, { signal: sig, timeoutMs: 1000, pollMs: 1 }, deps({}));
    await l.release();
  });

  it("can be cancelled while waiting", async () => {
    const holder = await acquireLock(file, { signal: sig, timeoutMs: 50 });
    const ctl = new AbortController();
    const p = acquireLock(file, { signal: ctl.signal, timeoutMs: 60_000, pollMs: 5 });
    setTimeout(() => ctl.abort(), 20);
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    await holder.release();
  });

  it("only one of many racing waiters wins a lock whose owner died", async () => {
    const me = defaultLockDeps();
    record(424242, me.host);
    const winners: number[] = [];
    let holding = 0;
    await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const l = await acquireLock(file, { signal: sig, timeoutMs: 5000, pollMs: 2 }, deps({ isAlive: (pid) => pid !== 424242, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }));
      winners.push(i);
      holding++;
      expect(holding).toBe(1);
      await new Promise((r) => setTimeout(r, 5));
      holding--;
      await l.release();
    }));
    expect(winners).toHaveLength(8); // all eventually served, one at a time
  });
});
