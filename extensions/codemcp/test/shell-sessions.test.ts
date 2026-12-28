// Real worker process (staged by `node scripts/build-native.mjs --debug`).
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellSessionStore, type SessionKey } from "../src/workspace/shell-sessions.js";

const bin = join(__dirname, "..", "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const key = (over: Partial<SessionKey> = {}): SessionKey => ({ caller: "alice", agentId: undefined, generation: 1, rootUri: "file:///a", name: "main", ...over });
const cell = (command: string, dir: string, signal = new AbortController().signal) => ({ command, cwd: dir, timeoutMs: 30_000, signal, workerBinary: bin });

describe.skipIf(!existsSync(bin))("persistent embedded shell sessions", () => {
  it("keep variables, functions and the directory between calls, and are private to caller, subagent run, generation and root", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      await store.run(key(), cell("x=41; f() { echo \"f:$1\"; }; mkdir -p sub && cd sub", dir));
      const r = await store.run(key(), cell("echo $((x+1)); f hi; basename \"$PWD\"", dir));
      expect(r.backend).toBe("embedded");
      expect(r.output.replace(/\r\n/g, "\n")).toMatch(/42\nf:hi\nsub\n/);
      for (const other of [key({ caller: "mallory" }), key({ agentId: "run-1" }), key({ agentId: "run-2" }), key({ generation: 2 }), key({ rootUri: "file:///b" }), key({ name: "other" })]) {
        const o = await store.run(other, cell("echo \"[${x:-unset}]\"", dir));
        expect(o.output).toContain("[unset]");
      }
      expect(store.size).toBe(7);
      const reset = await store.run(key(), cell("echo \"[${x:-unset}]\"", dir), { reset: true });
      expect(reset.output).toContain("[unset]");
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("keep what a cell exports or unsets, also for variables the worker started with", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    const env = { ...process.env, NODE_ENV: "host", LC_CM: "host" };
    try {
      const first = await store.run(key(), { ...cell('echo "$NODE_ENV"; export PATH="/cm-venv/bin:$PATH" NODE_ENV=mine; unset LC_CM', dir), env });
      expect(first.output.trim()).toBe("host");
      const r = await store.run(key(), { ...cell('echo "${PATH%%:*} $NODE_ENV ${LC_CM:-unset}"; node -p process.env.NODE_ENV', dir), env });
      expect(r.output.replace(/\r\n/g, "\n")).toBe("/cm-venv/bin mine unset\nmine\n");
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps the session when a cell is cancelled and reports a real exit status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      await store.run(key(), cell("keep=alive", dir));
      const ac = new AbortController();
      const p = store.run(key(), cell("sleep 30", dir, ac.signal));
      setTimeout(() => ac.abort(), 600); // a real running cell has to be cancelled
      await expect(p).rejects.toMatchObject({ code: "Cancelled" });
      const r = await store.run(key(), cell("echo $keep; exit 6", dir));
      expect(r.output).toContain("alive");
      expect(r.exitCode).toBe(6);
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("runs cells of one session one after the other and ends every session with the activation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      const [a, b] = await Promise.all([store.run(key(), cell("n=1; echo first", dir)), store.run(key(), cell("echo second-$n", dir))]);
      expect(a.output).toContain("first");
      expect(b.output).toContain("second-1");
    } finally {
      await store.closeAll();
      expect(store.size).toBe(0);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("ends the sessions of one owner with the cell they run, and no other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      await store.run(key(), cell("kept=yes", dir));
      await store.run(key({ agentId: "run-1" }), cell("true", dir));
      const running = expect(store.run(key({ agentId: "run-1" }), cell("sleep 30", dir))).rejects.toMatchObject({ code: "Internal" });
      await store.closeWhere((k) => k.agentId === "run-1");
      await running;
      expect(store.size).toBe(1);
      expect((await store.run(key(), cell("echo $kept", dir))).output).toContain("yes");
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("limits the sessions of one caller, and of a subagent run of it on its own", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      for (let i = 0; i < 4; i++) await store.run(key({ name: `s${i}` }), cell("true", dir));
      await expect(store.run(key({ name: "s4" }), cell("true", dir))).rejects.toMatchObject({ code: "RateLimited" });
      for (let i = 0; i < 4; i++) await store.run(key({ agentId: "run-1", name: `s${i}` }), cell("true", dir));
      await expect(store.run(key({ agentId: "run-1", name: "s4" }), cell("true", dir))).rejects.toMatchObject({ code: "RateLimited" });
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

describe.skipIf(!existsSync(bin))("session lifecycle", () => {
  it("counts the quota per structured owner: another generation or caller whose key shares a text prefix is not charged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      for (let i = 0; i < 4; i++) await store.run(key({ generation: 1, name: `s${i}` }), cell("true", dir));
      // The serialised owner of generation 1 is a text prefix of the keys of generation 10, 11, ...
      for (const generation of [10, 11, 100]) await expect(store.run(key({ generation }), cell("echo ok", dir))).resolves.toMatchObject({ exitCode: 0 });
      await expect(store.run(key({ generation: 1, name: "s4" }), cell("true", dir))).rejects.toMatchObject({ code: "RateLimited" });
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("settles the running cell and every queued cell exactly once when the session is closed, and the worker is gone afterwards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      let pid = 0;
      const outcomes: string[] = [];
      const track = (p: Promise<unknown>, name: string) => p.then(() => outcomes.push(`${name}:ok`), (e: { code?: string }) => outcomes.push(`${name}:${e.code}`));
      const running = track(store.run(key(), { ...cell("sleep 30", dir), onSpawn: (p) => (pid = p) }), "running");
      await new Promise((r) => setTimeout(r, 800));
      const queued = [track(store.run(key(), cell("echo never-1", dir)), "q1"), track(store.run(key(), cell("echo never-2", dir)), "q2")];
      const t0 = Date.now();
      await store.closeAll();
      await Promise.all([running, ...queued]);
      expect(Date.now() - t0).toBeLessThan(15_000);
      expect([...outcomes].sort()).toEqual(["q1:Internal", "q2:Internal", "running:Internal"]);
      expect(pid).toBeGreaterThan(0);
      expect(alive(pid)).toBe(false);
      expect(store.size).toBe(0);
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("never has two workers of one key at once across concurrent resets, and never replays a cell", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      const pids: number[] = [];
      const overlaps: number[] = [];
      const spawnCell = (command: string) => ({
        ...cell(command, dir),
        onSpawn: (p: number) => {
          if (pids.includes(p)) return;
          overlaps.push(...pids.filter(alive));
          pids.push(p);
        },
      });
      await store.run(key(), spawnCell("echo first >> log.txt"));
      const long = store.run(key(), spawnCell("sleep 30")).catch((e: { code?: string }) => e.code);
      await new Promise((r) => setTimeout(r, 600));
      const resets = await Promise.all([1, 2, 3].map((i) => store.run(key(), spawnCell(`echo reset-${i} >> log.txt`), { reset: true }).then((r) => r.exitCode, (e: { code?: string }) => e.code)));
      expect(await long).toBe("Internal");
      expect(resets.filter((r) => r === 0).length).toBeGreaterThanOrEqual(1);
      expect(overlaps).toEqual([]);
      const lines = readFileSync(join(dir, "log.txt"), "utf8").replace(/\r\n/g, "\n").trim().split("\n");
      expect(lines.filter((l) => l === "first")).toHaveLength(1);
      for (const i of [1, 2, 3]) expect(lines.filter((l) => l === `reset-${i}`).length).toBeLessThanOrEqual(1);
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("rejects a queued cell as soon as its signal aborts, without running it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      const ac = new AbortController();
      const first = store.run(key(), cell("sleep 3", dir)).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
      const queued = store.run(key(), cell("echo queued >> ran.txt", dir, ac.signal));
      const t0 = Date.now();
      setTimeout(() => ac.abort(), 100);
      await expect(queued).rejects.toMatchObject({ code: "Cancelled" });
      expect(Date.now() - t0).toBeLessThan(2500);
      await first;
      await store.run(key(), cell("true", dir));
      expect(existsSync(join(dir, "ran.txt"))).toBe(false);
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("starts no worker for a call that was cancelled while its reset ended the old session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      await store.run(key(), cell("true", dir));
      const ac = new AbortController();
      const reset = store.run(key(), cell("true", dir, ac.signal), { reset: true });
      ac.abort();
      await expect(reset).rejects.toMatchObject({ code: "Cancelled" });
      expect(store.size).toBe(0);
      expect((await store.run(key(), cell("echo again", dir))).output.trim()).toBe("again");
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("does not leak a secret that the truncated result cuts at the edge of the kept head", async () => {
    // The secret starts 21 bytes before the 224 KiB head limit; the result is masked before it is cut, not after.
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    const secret = "edge-secret-abcdefghijklmnopqrstuvwxyz";
    try {
      writeFileSync(join(dir, "p.js"), `const s=${JSON.stringify(secret)};const e="x".repeat(224*1024-21);process.stdout.write("a"+e+" "+s+" "+e+"\\n");process.stdout.write("y".repeat(200000)+"\\n");`);
      const r = await store.run(key(), { ...cell("node p.js", dir), env: { ...process.env, EDGE_API_KEY: secret } });
      expect(r.truncated).toBe(true);
      expect(r.output).toContain("bytes omitted");
      expect(r.output).not.toContain(secret);
      expect(r.output).not.toContain(secret.slice(0, 12));
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
