import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecLogStore, NO_LOG, type ExecLogOptions, type LogOpenOptions } from "../src/workspace/exec-log.js";
import { readLog } from "./support/exec-log-read.js";

const roots: string[] = [];
const stores: ExecLogStore[] = [];
const trackedStore = (...args: ConstructorParameters<typeof ExecLogStore>): ExecLogStore => {
  const s = new ExecLogStore(...args);
  stores.push(s);
  return s;
};
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), "cm-execlog-"));
  roots.push(d);
  return d;
};
afterEach(async () => {
  await Promise.all(stores.splice(0).map((s) => s.dispose()));
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

const o = (title = "echo hi", extra: Partial<LogOpenOptions> = {}): LogOpenOptions => ({ source: "command", title, operationId: "op-1", generation: 1, workspace: "ws-a", ...extra });
const body = (text: string): string[] => text.split("\n").filter((l) => !l.startsWith("# ") && l !== "");

describe("execution log", () => {
  it("records stdout and stderr in arrival order with a stream tag per line", async () => {
    const s = trackedStore(root());
    const h = s.open(o());
    h.write("out", "one\ntwo\n");
    h.write("err", "boom\n");
    h.write("out", "three\n");
    h.end("exit code 1");
    const r = (await readLog(s, h.id))!;
    expect(body(r.text)).toEqual(["out | one", "out | two", "err | boom", "out | three"]);
    expect(r.text).toContain("# ended: exit code 1");
    expect(r.info).toMatchObject({ state: "ended", status: "exit code 1", source: "command", operationId: "op-1" });
  });

  it("records the input (command and stdin) in order with the output", async () => {
    const s = trackedStore(root());
    const h = s.open(o());
    h.write("in", "echo hi\n");
    h.write("out", "hi\n");
    h.write("in", "typed line\n");
    h.write("err", "warn\n");
    h.end("exit code 0");
    expect(body((await readLog(s, h.id))!.text)).toEqual(["in  | echo hi", "out | hi", "in  | typed line", "err | warn"]);
  });

  it("joins a line split across chunks and never mixes the two streams' half lines", async () => {
    const s = trackedStore(root());
    const h = s.open(o());
    h.write("out", "hel");
    h.write("err", "e1\ne2 part");
    h.write("out", "lo\n");
    h.write("err", "ial\n");
    h.end("exit code 0");
    // a half line is finished when the other stream writes: the order is kept and no line mixes the two streams
    expect(body((await readLog(s, h.id))!.text)).toEqual(["out | hel", "err | e1", "err | e2 part", "out | lo", "err | ial"]);
  });

  it("writes a half line after a short silence and at the end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = trackedStore(root(), { idleFlushMs: 10 });
    const h = s.open(o());
    h.write("out", "Password: ");
    vi.advanceTimersByTime(60);
    vi.useRealTimers();
    expect(body((await readLog(s, h.id))!.text)).toEqual(["out | Password: "]);
    h.write("err", "tail without newline");
    h.end("timed out");
    expect(body((await readLog(s, h.id))!.text)).toEqual(["out | Password: ", "err | tail without newline"]);
  });

  it("drops terminal control sequences and treats a bare carriage return as a line end", async () => {
    const s = trackedStore(root());
    const h = s.open(o("\x1b[31mred title\x1b[0m"));
    h.write("out", "\x1b[32mgreen\x1b[0m\r10%\r20%\r\nbell\x07\x00 done\n");
    h.end("exit code 0");
    const r = (await readLog(s, h.id))!;
    expect(r.info.title).toBe("red title");
    expect(body(r.text)).toEqual(["out | green", "out | 10%", "out | 20%", "out | bell done"]);
    expect(r.text).not.toContain("\x1b");
  });

  it("keeps many concurrent runs apart", async () => {
    const s = trackedStore(root());
    const hs = Array.from({ length: 12 }, (_, i) => s.open(o(`job ${i}`, { operationId: `op-${i}` })));
    await Promise.all(hs.map(async (h, i) => {
      for (let k = 0; k < 20; k++) {
        h.write(i % 2 === 0 ? "out" : "err", `job${i} line${k}\n`);
        if (k % 5 === 0) await Promise.resolve();
      }
      h.end("exit code 0");
    }));
    for (let i = 0; i < hs.length; i++) {
      const lines = body((await readLog(s, hs[i]!.id))!.text);
      expect(lines).toHaveLength(20);
      expect(lines.every((l, k) => l === `${i % 2 === 0 ? "out" : "err"} | job${i} line${k}`)).toBe(true);
    }
    expect(s.list()).toHaveLength(12);
  });

  it("stops storing at the per-log limit, says so once and counts what was dropped", async () => {
    const s = trackedStore(root(), { maxLogBytes: 400 });
    const h = s.open(o());
    for (let i = 0; i < 50; i++) h.write("out", `line number ${i}\n`);
    h.end("exit code 0");
    const r = (await readLog(s, h.id))!;
    expect(r.text.match(/log limit reached/g)).toHaveLength(1);
    expect(r.info.capped).toBe(true);
    expect(r.info.droppedBytes).toBeGreaterThan(0);
    expect(r.info.bytes).toBeLessThan(700);
    expect(r.text).toContain("out | line number 0");
    expect(r.text).not.toContain("line number 49");
  });

  it("stores nothing after the note of the limit, although a later chunk would fit", async () => {
    const s = trackedStore(root(), { maxLogBytes: 400 });
    const h = s.open(o());
    h.write("out", "before\n");
    h.write("out", `${"x".repeat(1000)}\n`);
    h.write("out", "small\n");
    const r = (await readLog(s, h.id))!;
    expect(r.text).toContain("out | before");
    expect(r.text.trimEnd().endsWith("the rest of the output was not stored")).toBe(true);
    expect(r.info.droppedBytes).toBeGreaterThan(1000);
    await s.clear();
    h.write("out", "after the clear\n");
    h.end("exit code 0");
    expect((await readLog(s, h.id))!.text).toContain("out | after the clear");
  });

  it("notes every stretch of output the disk could not take in time", async () => {
    const s = trackedStore(root(), { maxPendingBytes: 500 });
    const h = s.open(o());
    for (const part of ["first", "second", "third"]) {
      await s.settled();
      h.write("out", `${part}\n`);
      h.write("out", `${"x".repeat(1000)}\n`);
    }
    h.end("exit code 0");
    const { text } = (await readLog(s, h.id))!;
    expect(body(text)).toHaveLength(3);
    expect(text.match(/could not keep up/g)).toHaveLength(3);
  });

  it("removes the oldest ended logs over the count and the byte budget but never a running one", async () => {
    let t = 1000;
    const s = trackedStore(root(), { now: () => t, maxLogs: 3, ttlMs: () => 1e9 });
    const running = s.open(o("running"));
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      t += 10;
      const h = s.open(o(`done ${i}`));
      h.write("out", "x\n");
      t += 10;
      h.end("exit code 0");
      ids.push(h.id);
    }
    const left = s.list().map((l) => l.title);
    expect(left).toContain("running");
    expect(left.filter((x) => x.startsWith("done"))).toHaveLength(2); // 3 logs in total: the running one and the 2 newest ended
    expect(left).toContain("done 4");
    expect(await readLog(s, ids[0]!)).toBeUndefined();
    running.end("exit code 0");
  });

  it("sweeps by itself on a timer: ended logs past their deadline go, running ones stay, the timer ends with the last log", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let t = 0;
      const s = trackedStore(root(), { now: () => t, ttlMs: () => 1000, sweepMs: 100 });
      const a = s.open(o("a"));
      const live = s.open(o("live"));
      a.end("exit code 0");
      expect(s.list().find((l) => l.title === "a")!.expiresAt).toBe(1000);
      expect(s.list().find((l) => l.title === "live")!.expiresAt).toBeUndefined();
      t = 999;
      vi.advanceTimersByTime(100);
      expect(s.list().map((l) => l.title).sort()).toEqual(["a", "live"]);
      t = 1500;
      vi.advanceTimersByTime(100);
      expect(s.list().map((l) => l.title)).toEqual(["live"]);
      live.end("exit code 0");
      t = 9000;
      vi.advanceTimersByTime(100);
      expect(s.list()).toEqual([]);
      expect(vi.getTimerCount()).toBe(1); // only the heartbeat of the host directory is left; the sweep timer ended
      await s.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps ended logs past their deadline when automatic cleanup is off, but still enforces the count limit", () => {
    let t = 0;
    const s = trackedStore(root(), { now: () => t, ttlMs: () => 1000, autoCleanup: () => false, maxLogs: 2 });
    const a = s.open(o("a"));
    a.end("exit code 0");
    t = 50_000;
    expect(s.sweep()).toBe(0);
    expect(s.list()[0]!.expiresAt).toBeUndefined();
    for (const n of ["b", "c"]) s.open(o(n)).end("exit code 0");
    expect(s.list()).toHaveLength(2);
    s.dispose();
  });

  it("removes ended logs after their time", async () => {
    let t = 0;
    const s = trackedStore(root(), { now: () => t, ttlMs: () => 1000 });
    const a = s.open(o("a"));
    a.end("exit code 0");
    t = 5000;
    const b = s.open(o("b")); // opening prunes
    expect(s.list().map((l) => l.title)).toEqual(["b"]);
    expect(await readLog(s, a.id)).toBeUndefined();
    b.end("x");
  });

  it("cleans the logs of one workspace or of all of them, running logs only emptied", async () => {
    const s = trackedStore(root());
    const a1 = s.open(o("a1", { workspace: "ws-a" }));
    const b1 = s.open(o("b1", { workspace: "ws-b" }));
    const a2 = s.open(o("a2", { workspace: "ws-a" }));
    a1.end("exit code 0");
    b1.end("exit code 0");
    expect(await s.clear({ workspace: "ws-a" })).toEqual({ removed: 1, restarted: 1 });
    expect(s.list().map((l) => l.title).sort()).toEqual(["a2", "b1"]);
    expect(await readLog(s, b1.id)).toBeDefined();
    expect(await s.clear({ workspace: "ws-none" })).toEqual({ removed: 0, restarted: 0 });
    expect(s.list()).toHaveLength(2);
    a2.end("exit code 0");
    expect(await s.clear("all")).toEqual({ removed: 2, restarted: 0 });
    expect(s.list()).toEqual([]);
  });

  it("clear removes every ended log and empties a running one without stopping it", async () => {
    const dir = root();
    const s = trackedStore(dir);
    const done = s.open(o("done"));
    done.write("out", "old\n");
    done.end("exit code 0");
    const live = s.open(o("live"));
    live.write("out", "before\n");
    const r = await s.clear();
    expect(r).toEqual({ removed: 1, restarted: 1 });
    expect(s.list().map((l) => l.title)).toEqual(["live"]);
    expect(await readLog(s, done.id)).toBeUndefined();
    live.write("out", "after\n");
    live.end("exit code 0");
    const text = (await readLog(s, live.id))!.text;
    expect(text).toContain("cleared");
    expect(text).not.toContain("before");
    expect(body(text)).toEqual(["out | after"]);
    await s.settled();
    expect(readdirSync(join(dir, readdirSync(dir)[0]!)).filter((f) => f.endsWith(".log"))).toHaveLength(1);
    expect((await s.clear()).removed).toBe(1);
    await s.settled();
    expect(readdirSync(join(dir, readdirSync(dir)[0]!)).filter((f) => f.endsWith(".log"))).toHaveLength(0);
  });

  it("records nothing when switched off or when there is no storage, and never throws into the run", () => {
    const off = trackedStore(root(), { enabled: () => false });
    expect(off.open(o())).toBe(NO_LOG);
    const none = trackedStore(undefined);
    const h = none.open(o());
    expect(h).toBe(NO_LOG);
    h.write("out", "x");
    h.setRef("proc-1");
    h.end("exit code 0");
    expect(none.list()).toEqual([]);
  });

  it("reads an unknown or removed id as nothing and ignores writes after the end", async () => {
    const s = trackedStore(root());
    expect(await readLog(s, "log-nope")).toBeUndefined();
    const h = s.open(o());
    h.end("exit code 0");
    h.write("out", "late\n");
    h.end("again");
    const r = (await readLog(s, h.id))!;
    expect(r.text).not.toContain("late");
    expect(r.info.status).toBe("exit code 0");
  });

  it("links a log to the process that was created after it", () => {
    const s = trackedStore(root());
    const h = s.open(o("p", { source: "process" }));
    expect(s.list()[0]!.ref).toBeUndefined();
    h.setRef("proc-abc");
    expect(s.list()[0]).toMatchObject({ ref: "proc-abc", source: "process" });
  });

  it("removes its own directory when disposed and stale directories of crashed hosts when it starts", async () => {
    const dir = root();
    const stale = join(dir, "h-stale");
    mkdirSync(stale);
    writeFileSync(join(stale, "x.log"), "x");
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    utimesSync(stale, old, old);
    const fresh = join(dir, "h-fresh");
    mkdirSync(fresh);
    const other = join(dir, "keep-me");
    mkdirSync(other);
    const s = trackedStore(dir);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    const h = s.open(o());
    h.end("exit code 0");
    await s.dispose();
    expect(readdirSync(dir).sort()).toEqual(["h-fresh", "keep-me"]);
    expect(s.open(o())).toBe(NO_LOG);
  });

  it("settings are read at every open", () => {
    let on = true;
    const opts: ExecLogOptions = { enabled: () => on };
    const s = trackedStore(root(), opts);
    expect(s.open(o())).not.toBe(NO_LOG);
    on = false;
    expect(s.open(o())).toBe(NO_LOG);
  });
});
