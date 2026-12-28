// Real process tests: spawns the actual Rust gateway built by `pnpm build:rust`.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GatewayProcess } from "../src/ui/gateway.js";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(here, "../bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");

// Each run owns its state directory: a gateway of the person's own editor holds the default one (one gateway per directory).
const stateDir = mkdtempSync(join(tmpdir(), "codemcp-gw-test-"));
const env: NodeJS.ProcessEnv = { ...process.env, CODEMCP_STATE_DIR: stateDir };
afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

beforeAll(() => {
  if (!existsSync(BIN)) throw new Error("gateway binary missing: run `pnpm build:rust` (or `node scripts/build-native.mjs --debug`) first");
});

describe("GatewayProcess (real Rust gateway)", () => {
  it("starts, answers typed requests, and stops by closing stdin", async () => {
    const g = new GatewayProcess(BIN, () => undefined, env);
    const s = await g.start();
    expect(s.state).toBe("ready");
    expect(await g.request("ping", { n: 1 })).toEqual({ pong: true, echo: { n: 1 } });
    expect(await g.request("status")).toMatchObject({ component: "gateway", protocolVersion: 1 });
    await expect(g.request("nope")).rejects.toMatchObject({ code: "UnknownMethod" });
    const t0 = Date.now();
    await g.stop();
    expect(Date.now() - t0).toBeLessThan(1500); // graceful (EOF), not the kill escalation
    expect(g.state.state).toBe("stopped");
    await expect(g.request("ping")).rejects.toMatchObject({ code: "TransportUnavailable" });
  });

  it("reports a crashed child as failed and rejects in-flight requests", async () => {
    const g = new GatewayProcess(BIN, () => undefined, env);
    await g.start();
    const pid = (g.state as { pid: number }).pid;
    // Held back from the child, so it is still unanswered when the child dies.
    // The child process is private; only its stdin is touched.
    const held = g as unknown as { child: { stdin: { cork(): void } } };
    held.child.stdin.cork();
    const inflight = expect(g.request("ping", {}, 3000)).rejects.toMatchObject({ code: "TransportUnavailable" });
    process.kill(pid);
    await inflight;
    await new Promise((r) => setTimeout(r, 200));
    expect(g.state.state).toBe("failed");
    await expect(g.request("ping")).rejects.toMatchObject({ code: "TransportUnavailable" });
    await g.stop();
  });

  it("fails cleanly when the binary is missing", async () => {
    const g = new GatewayProcess(join(here, "does-not-exist"), () => undefined, env);
    const s = await g.start();
    expect(s).toMatchObject({ state: "failed", reason: expect.stringContaining("not found") });
    expect(JSON.stringify(s)).not.toContain(here);
  });

  it("two instances are independent children and neither outlives stop()", async () => {
    // One gateway owns a state directory: the second needs its own, or it only answers "busy" and has no process.
    const other = mkdtempSync(join(tmpdir(), "codemcp-gw-test-"));
    const a = new GatewayProcess(BIN, () => undefined, env);
    const b = new GatewayProcess(BIN, () => undefined, { ...env, CODEMCP_STATE_DIR: other });
    try {
      await Promise.all([a.start(), b.start()]);
      expect([a.state, b.state]).toMatchObject([{ state: "ready", pid: expect.any(Number) }, { state: "ready", pid: expect.any(Number) }]);
      const pids = [a, b].map((g) => (g.state as { pid: number }).pid);
      expect(new Set(pids).size).toBe(2);
      await Promise.all([a.stop(), b.stop()]);
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      await Promise.all([a.stop(), b.stop()]);
      rmSync(other, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
