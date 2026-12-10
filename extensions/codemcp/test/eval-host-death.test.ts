// When the editor goes away without a clean shutdown (a crash, a kill, closing the window under a busy host), no kernel may live on.
// A stand-in host starts the REAL runner or worker exactly as the backends do (same stdio, same flags), then is killed on its own
// (not its tree): the kernel must notice that its control channel is gone and exit.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUN_PATH, WORKER_PATH } from "./support/bun-eval.js";
import { RUNNER } from "./support/eval-python.js";

vi.setConfig({ testTimeout: 60_000 });
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid: number, ms = 20_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end && alive(pid)) await new Promise((r) => setTimeout(r, 200));
  return !alive(pid);
}
const python = process.platform === "win32" ? "python" : "python3";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); });

/** Runs `script` as a host process; resolves with what it printed as JSON on its first line and the process itself. */
function host(script: string): Promise<{ info: Record<string, number>; pid: number }> {
  const dir = mkdtempSync(join(tmpdir(), "cm-hostdeath-"));
  const child = spawn(process.execPath, ["-e", script], { cwd: dir, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  let kernel: number | undefined;
  // The kernel inherits the host's directory as its cwd, so on Windows the directory cannot go while the kernel (or its handle) lives:
  // end whatever is left, wait until it is verifiably gone, and retry the removal for a bounded time.
  cleanup.push(async () => {
    try { child.kill("SIGKILL"); } catch { /* gone */ }
    if (kernel !== undefined) {
      try { process.kill(kernel, "SIGKILL"); } catch { /* gone */ }
      await gone(kernel, 10_000);
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  });
  return new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const info = JSON.parse(buf.slice(0, nl)) as Record<string, number>;
        kernel = info["kernel"];
        resolve({ info, pid: child.pid! });
      }
    });
    child.once("exit", () => reject(new Error("the stand-in host exited early")));
  });
}
const kill = (pid: number): void => { process.kill(pid, "SIGKILL"); };

describe("a kernel never outlives its host", () => {
  it("python: the runner exits when the host is killed", async () => {
    const script = `
      const { spawn } = require("node:child_process");
      const k = spawn(${JSON.stringify(python)}, ["-u", "-X", "utf8", ${JSON.stringify(RUNNER)}], { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
      k.stdout.on("data", () => {}); k.stderr.on("data", () => {}); k.stdio[4].on("data", () => {});
      setTimeout(() => { console.log(JSON.stringify({ kernel: k.pid })); }, 1500);
      setInterval(() => {}, 1000);
    `;
    const h = await host(script);
    expect(alive(h.info["kernel"]!)).toBe(true);
    kill(h.pid);
    expect(await gone(h.info["kernel"]!), "the Python runner outlived its host").toBe(true);
  });

  it.skipIf(!BUN_PATH)("bun: the worker exits when the host is killed", async () => {
    const script = `
      const { fork } = require("node:child_process");
      const k = fork(${JSON.stringify(WORKER_PATH)}, [], { execPath: ${JSON.stringify(BUN_PATH)}, execArgv: ["--no-install", "--no-env-file"], stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json", windowsHide: true, detached: process.platform !== "win32" });
      k.stdout.on("data", () => {}); k.stderr.on("data", () => {});
      setTimeout(() => { console.log(JSON.stringify({ kernel: k.pid })); }, 1500);
      setInterval(() => {}, 1000);
    `;
    const h = await host(script);
    expect(alive(h.info["kernel"]!)).toBe(true);
    kill(h.pid);
    expect(await gone(h.info["kernel"]!), "the Bun worker outlived its host").toBe(true);
  });
});
