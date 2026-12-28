import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, defaultLockDeps, heartbeat, type LockDeps } from "../src/workspace/assets/lock.js";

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

  it("breaks a lock at once when its owner on this host is dead", async () => {
    const me = defaultLockDeps();
    record(424242, me.host);
    await expect(acquireLock(file, { signal: sig, timeoutMs: 20, pollMs: 1 }, deps({ isAlive: () => true }))).rejects.toMatchObject({ code: "busy" });
    expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(424242);
    const l = await acquireLock(file, { signal: sig, timeoutMs: 1000, pollMs: 1 }, deps({ isAlive: () => false }));
    expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
    await l.release();
  });

  it("breaks a lock nobody renews: its pid now names another process, or its host name is gone", async () => {
    for (const host of [defaultLockDeps().host, "a-container-that-was-rebuilt"]) {
      record(424242, host);
      utimesSync(file, 1, 1);
      const l = await acquireLock(file, { signal: sig, timeoutMs: 5000, pollMs: 1000 }, deps({ isAlive: () => true }));
      expect(JSON.parse(readFileSync(file, "utf8")), host).toMatchObject({ pid: process.pid });
      await l.release();
    }
  });

  it("never breaks a lock that is renewed, nor one that only looks old because the computer slept", async () => {
    for (const host of [defaultLockDeps().host, "some-other-machine"]) {
      // the clock runs a day ahead of the file on every look, yet the file keeps changing
      record(424242, host);
      let beats = 0;
      let clock = Date.now();
      const renewing = deps({ isAlive: () => true, now: () => clock, sleep: async (ms) => { clock += ms; beats++; utimesSync(file, beats, beats); } });
      await expect(acquireLock(file, { signal: sig, timeoutMs: 600_000, pollMs: 1000 }, renewing), host).rejects.toMatchObject({ code: "busy" });
      expect(beats).toBeGreaterThan(200);
      // one short wait during which the clock jumped an hour is no proof of anything
      utimesSync(file, 1, 1);
      let slept = Date.now();
      const woken = deps({ isAlive: () => true, now: () => slept, sleep: async () => { slept += 3_600_000; } });
      await expect(acquireLock(file, { signal: sig, timeoutMs: 10_000, pollMs: 1000 }, woken), host).rejects.toMatchObject({ code: "busy" });
      expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(424242);
      rmSync(file);
    }
  });

  it("a holder renews its file until it stops or the file is no longer its own", async () => {
    writeFileSync(file, "x");
    let mine = true;
    const old = (): void => utimesSync(file, 1, 1);
    const renewed = (): boolean => statSync(file).mtimeMs > 1_000_000;
    const until = async (f: () => boolean): Promise<void> => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); expect(f()).toBe(true); };
    old();
    const b = heartbeat(file, 5, () => Promise.resolve(mine));
    await until(renewed);
    mine = false;
    await new Promise((r) => setTimeout(r, 40));
    old();
    await new Promise((r) => setTimeout(r, 40));
    expect(renewed()).toBe(false);
    await b.stop();
    const c = heartbeat(file, 5, () => Promise.resolve(true));
    await until(renewed);
    await c.stop();
    old();
    await new Promise((r) => setTimeout(r, 40));
    expect(renewed()).toBe(false);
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
