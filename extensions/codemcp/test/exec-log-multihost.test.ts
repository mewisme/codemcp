import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecLogStore, NO_LOG, protectWindowsDir, type LogOpenOptions, type LogProbe } from "../src/workspace/exec-log.js";
import { readLog } from "./support/exec-log-read.js";

const roots: string[] = [];
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), "cm-multihost-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  vi.useRealTimers();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

const o = (title = "echo hi"): LogOpenOptions => ({ source: "command", title, operationId: "op-1", generation: 1, workspace: "ws-a" });
const DAY = 24 * 60 * 60_000;
const T0 = 1_800_000_000_000;

/** A directory the way another host leaves it: an owner record and a heartbeat, plus a log file. */
function host(parent: string, name: string, rec: { pid: number; startedAt: number; beat?: number }): string {
  const d = join(parent, name);
  mkdirSync(d);
  writeFileSync(join(d, "owner.json"), JSON.stringify({ v: 1, pid: rec.pid, startedAt: rec.startedAt }));
  if (rec.beat !== undefined) writeFileSync(join(d, "heartbeat"), String(rec.beat));
  writeFileSync(join(d, "log-x.log"), "x");
  return d;
}

describe("directories of other hosts", () => {
  const probe = (alive: Set<number>, startedAt?: number) => (pid: number): LogProbe => ({ alive: alive.has(pid), startedAt });

  it("removes a host's directory only when its process is gone and its heartbeat is stale", () => {
    const dir = root();
    const dead = host(dir, "h-dead", { pid: 111, startedAt: T0 - 5 * DAY, beat: T0 - 2 * DAY });
    const deadFresh = host(dir, "h-dead-fresh", { pid: 112, startedAt: T0 - 5 * DAY, beat: T0 - 60_000 });
    new ExecLogStore(dir, { now: () => T0, probe: probe(new Set()) });
    expect(existsSync(dead)).toBe(false);
    // the process looks gone but the heartbeat is fresh (another pid namespace, say): ambiguous, so it stays
    expect(existsSync(deadFresh)).toBe(true);
  });

  it("never removes a live host's directory, however old its heartbeat is", () => {
    const dir = root();
    const suspended = host(dir, "h-suspended", { pid: 222, startedAt: T0 - 9 * DAY, beat: T0 - 3 * DAY });
    const old = new Date(T0 - 9 * DAY);
    utimesSync(suspended, old, old);
    new ExecLogStore(dir, { now: () => T0, probe: probe(new Set([222])) });
    expect(existsSync(suspended)).toBe(true);
  });

  it("removes a directory whose pid was reused by a process that started later, and keeps one whose start time matches", () => {
    const dir = root();
    const reused = host(dir, "h-reused", { pid: 333, startedAt: T0 - 5 * DAY, beat: T0 - 2 * DAY });
    new ExecLogStore(dir, { now: () => T0, probe: probe(new Set([333]), T0 - 60_000) });
    expect(existsSync(reused)).toBe(false);
    const same = host(dir, "h-same", { pid: 334, startedAt: T0 - 5 * DAY, beat: T0 - 2 * DAY });
    new ExecLogStore(dir, { now: () => T0, probe: probe(new Set([334]), T0 - 5 * DAY + 800) });
    expect(existsSync(same)).toBe(true);
  });

  it("keeps a directory with a missing heartbeat while its record is recent", () => {
    const dir = root();
    const young = host(dir, "h-young", { pid: 444, startedAt: T0 - 60_000 });
    new ExecLogStore(dir, { now: () => T0, probe: probe(new Set()) });
    expect(existsSync(young)).toBe(true);
  });

  it("treats a directory without a readable record as ambiguous until it is a day old", () => {
    const dir = root();
    const fresh = join(dir, "h-norecord");
    mkdirSync(fresh);
    const garbled = join(dir, "h-garbled");
    mkdirSync(garbled);
    writeFileSync(join(garbled, "owner.json"), "{not json");
    const old = join(dir, "h-old");
    mkdirSync(old);
    const longAgo = new Date(Date.now() - 3 * DAY);
    utimesSync(old, longAgo, longAgo);
    new ExecLogStore(dir, { probe: probe(new Set()) });
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(garbled)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it("keeps a running host's directory through days of activity because its heartbeat is refreshed, and never touches its own", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const dir = root();
    let now = T0;
    const a = new ExecLogStore(dir, { now: () => now, heartbeatMs: 1000, pid: 5001, probe: probe(new Set()) });
    const h = a.open(o());
    h.write("out", "hello\n");
    const mine = readdirSync(dir)[0]!;
    const beatFile = join(dir, mine, "heartbeat");
    expect(Number(readFileSync(beatFile, "utf8"))).toBe(T0);
    for (let day = 1; day <= 3; day++) {
      now = T0 + day * DAY;
      vi.advanceTimersByTime(1000);
      for (let i = 0; i < 2000 && Number(readFileSync(beatFile, "utf8")) !== now; i++) await new Promise((r) => setTimeout(r, 5));
      expect(Number(readFileSync(beatFile, "utf8"))).toBe(now);
      // a second host starting now cannot tell this one from a dead one except by the heartbeat; the heartbeat is fresh
      const b = new ExecLogStore(dir, { now: () => now, probe: probe(new Set()) });
      expect(existsSync(join(dir, mine))).toBe(true);
      await b.dispose();
    }
    expect(readFileSync(join(dir, mine, "owner.json"), "utf8")).toContain("5001");
    expect((await readLog(a, h.id))!.text).toContain("out | hello");
    await a.dispose();
    expect(existsSync(join(dir, mine))).toBe(false);
  });

  it("once the heartbeat stops (the host crashed) a later host removes the directory", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const dir = root();
    let now = T0;
    const a = new ExecLogStore(dir, { now: () => now, pid: 6001 });
    a.open(o());
    const mine = readdirSync(dir)[0]!;
    now = T0 + 2 * DAY;
    new ExecLogStore(dir, { now: () => now, probe: probe(new Set()) });
    expect(existsSync(join(dir, mine))).toBe(false);
    await a.dispose();
  });
});

describe("private storage", () => {
  it.skipIf(process.platform === "win32")("makes directories 0700 and log files 0600 and narrows a folder that was wider", async () => {
    const parent = root();
    const dir = join(parent, "exec-logs");
    mkdirSync(dir, { mode: 0o777 });
    const s = new ExecLogStore(dir);
    const h = s.open(o());
    h.write("out", "secret-ish\n");
    h.end("exit code 0");
    await s.settled();
    const mine = readdirSync(dir).find((n) => n.startsWith("h-"))!;
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, mine)).mode & 0o777).toBe(0o700);
    for (const f of readdirSync(join(dir, mine))) expect(statSync(join(dir, mine, f)).mode & 0o777, f).toBe(0o600);
    expect(s.storage()).toEqual({ ok: true, reason: undefined });
  });

  it("switches logging off visibly when the private folder cannot be made, and the run is unaffected", () => {
    const parent = root();
    const blocked = join(parent, "exec-logs");
    writeFileSync(blocked, "a file where the folder should be");
    const s = new ExecLogStore(blocked);
    const h = s.open(o());
    expect(h).toBe(NO_LOG);
    expect(() => { h.write("out", "x"); h.end("exit code 0"); }).not.toThrow();
    const st = s.storage();
    expect(st.ok).toBe(false);
    expect(st.reason).toMatch(/not logged/);
    expect(st.reason).not.toContain(parent);
    expect(s.list()).toEqual([]);
  });

  it("says so when there is no storage folder at all", () => {
    expect(new ExecLogStore(undefined).storage().ok).toBe(false);
  });
  it("writes nothing into a new directory until it is restricted, then writes what was queued", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const dir = root();
    const s = new ExecLogStore(dir, { protect: () => gate });
    const h = s.open(o());
    h.write("out", "queued\n");
    h.end("exit code 0");
    const mine = join(dir, readdirSync(dir)[0]!);
    await new Promise((r) => setTimeout(r, 20));
    expect(readdirSync(mine).filter((f) => f.endsWith(".log"))).toEqual([]);
    release();
    expect((await readLog(s, h.id))!.text).toContain("out | queued");
    expect(s.storage().ok).toBe(true);
    await s.dispose();
  });

  it("discards the output and turns logging off visibly when the restriction fails, without affecting the run", async () => {
    const dir = root();
    const s = new ExecLogStore(dir, { protect: () => Promise.reject(new Error(`icacls failed for ${dir}`)) });
    const h = s.open(o());
    expect(() => { h.write("out", "never stored\n"); h.end("exit code 0"); }).not.toThrow();
    await s.settled();
    for (let i = 0; i < 100 && s.storage().ok; i++) await new Promise((r) => setImmediate(r));
    const st = s.storage();
    expect(st.ok).toBe(false);
    expect(st.reason).toMatch(/not logged/);
    expect(st.reason).not.toContain(dir);
    expect(s.open(o())).toBe(NO_LOG);
    expect(s.list()).toEqual([]);
    for (let i = 0; i < 100 && readdirSync(dir).some((n) => n.startsWith("h-")); i++) await new Promise((r) => setTimeout(r, 10));
    expect(readdirSync(dir).filter((n) => n.startsWith("h-"))).toEqual([]);
  });

  it.skipIf(process.platform !== "win32")("on Windows the host directory and its log files carry an ACL for the current user only", async () => {
    const dir = root();
    const s = new ExecLogStore(dir);
    const h = s.open(o());
    h.write("out", "x\n");
    h.end("exit code 0");
    await readLog(s, h.id);
    expect(s.storage()).toEqual({ ok: true, reason: undefined });
    const mine = join(dir, readdirSync(dir).find((n) => n.startsWith("h-"))!);
    const system32 = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32");
    const who = execFileSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" });
    const user = /^"([^"]+)"/.exec(who.trim())![1]!.toLowerCase();
    for (const target of [mine, join(mine, readdirSync(mine).find((f) => f.endsWith(".log"))!)]) {
      const listing = execFileSync(join(system32, "icacls.exe"), [target], { encoding: "utf8" });
      expect(listing.match(/:\(/g)?.length, listing).toBe(1);
      expect(listing.toLowerCase()).toContain(user);
      expect(listing).not.toMatch(/Everyone|Authenticated Users|BUILTIN\\Users/i);
    }
    await s.dispose();
  });

  it.skipIf(process.platform !== "win32")("on Windows a folder that already carries explicit extra entries ends with the current user's only", async () => {
    const dir = join(root(), "explicit");
    mkdirSync(dir);
    const icacls = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");
    // Well-known SIDs (Users, Everyone) added as explicit entries, the way an elevated creator's default ACL looks.
    execFileSync(icacls, [dir, "/grant", "*S-1-5-32-545:(OI)(CI)R", "*S-1-1-0:(OI)(CI)R"]);
    expect(execFileSync(icacls, [dir], { encoding: "utf8" }).match(/:\(/g)!.length).toBeGreaterThan(1);
    await protectWindowsDir(dir);
    const listing = execFileSync(icacls, [dir], { encoding: "utf8" });
    expect(listing.match(/:\(/g)?.length, listing).toBe(1);
    expect(listing).not.toMatch(/Everyone|Authenticated Users|BUILTIN\\Users/i);
  });

  describe("the restriction read back in another display language", () => {
    const sid = "S-1-5-21-1-2-3-1001";
    /** The system tools of a German Windows; the ACL they save is what `entries` says. */
    const tools = (entries: string, user = sid) => async (exe: string, args: string[]): Promise<string> => {
      if (exe === "whoami.exe") return `"rechner\\k","${user}"\r\n`;
      if (args[1] === "/save") await writeFile(args[2]!, `h-1\r\nD:${entries}\r\n`, "utf16le");
      return args[1] === "/findsid" ? `SID gefunden: ${args[0]}.\r\n` : "1 Dateien erfolgreich verarbeitet, bei 0 Dateien ist ein Verarbeitungsfehler aufgetreten.\r\n";
    };

    it("is accepted for the one entry of the current user", async () => {
      const dir = root();
      mkdirSync(dir, { recursive: true });
      await protectWindowsDir(dir, tools(`PAI(A;OICI;FA;;;${sid})`));
      await protectWindowsDir(dir, tools("PAI(A;OICI;FA;;;LA)", "S-1-5-21-1-2-3-500"));
      expect(readdirSync(dir)).toEqual([]);
    });

    it.each([
      ["another user's entry", "PAI(A;OICI;FA;;;S-1-5-21-1-2-3-1002)"],
      ["a second entry", `PAI(A;OICI;FA;;;${sid})(A;OICI;FR;;;WD)`],
      ["inherited entries let in", `AI(A;OICI;FA;;;${sid})`],
      ["the built-in administrator while someone else runs", "PAI(A;OICI;FA;;;LA)"],
      ["no entry", "PAI"],
    ])("is refused for %s", async (_what, entries) => {
      const dir = root();
      mkdirSync(dir, { recursive: true });
      await expect(protectWindowsDir(dir, tools(entries))).rejects.toThrow(/not limited to the current user/);
    });
  });

  it("dispose abandons queued writes and leaves nothing behind", async () => {
    const dir = root();
    const s = new ExecLogStore(dir);
    const h = s.open(o());
    for (let i = 0; i < 200; i++) h.write("out", `line ${i}\n`);
    await s.dispose();
    expect(readdirSync(dir)).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    expect(readdirSync(dir)).toEqual([]);
    expect(s.open(o())).toBe(NO_LOG);
  });
});
