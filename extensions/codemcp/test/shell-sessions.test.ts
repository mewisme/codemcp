// Real worker process (staged by `node scripts/build-native.mjs --debug`).
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellSessionStore, type SessionKey } from "../src/workspace/shell-sessions.js";

const bin = join(__dirname, "..", "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const key = (over: Partial<SessionKey> = {}): SessionKey => ({ caller: "alice", generation: 1, root: 0, name: "main", ...over });
const cell = (command: string, dir: string, signal = new AbortController().signal) => ({ command, cwd: dir, timeoutMs: 30_000, signal, workerBinary: bin });

describe.skipIf(!existsSync(bin))("persistent embedded shell sessions", () => {
  it("keep variables, functions and the directory between calls, and are private to caller, generation and root", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      await store.run(key(), cell("x=41; f() { echo \"f:$1\"; }; mkdir -p sub && cd sub", dir));
      const r = await store.run(key(), cell("echo $((x+1)); f hi; basename \"$PWD\"", dir));
      expect(r.backend).toBe("embedded");
      expect(r.output.replace(/\r\n/g, "\n")).toMatch(/42\nf:hi\nsub\n/);
      for (const other of [key({ caller: "mallory" }), key({ generation: 2 }), key({ root: 1 }), key({ name: "other" })]) {
        const o = await store.run(other, cell("echo \"[${x:-unset}]\"", dir));
        expect(o.output).toContain("[unset]");
      }
      expect(store.size).toBe(5);
      const reset = await store.run(key(), cell("echo \"[${x:-unset}]\"", dir), { reset: true });
      expect(reset.output).toContain("[unset]");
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

  it("limits the sessions of one caller", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sess-"));
    const store = new ShellSessionStore();
    try {
      for (let i = 0; i < 4; i++) await store.run(key({ name: `s${i}` }), cell("true", dir));
      await expect(store.run(key({ name: "s4" }), cell("true", dir))).rejects.toMatchObject({ code: "RateLimited" });
    } finally {
      await store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
