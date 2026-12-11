// Looking at a tree again after a termination that could not prove its end.
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { retryTermination, type Termination } from "../src/workspace/proctree.js";

describe("retryTermination", () => {
  it("answers with the earlier outcome when nothing identified the tree (a bare pid may have been reused)", async () => {
    const prior: Termination = { outcome: "unknown", survivors: 0, method: process.platform === "win32" ? "taskkill" : "process-group" };
    expect(await retryTermination(process.pid, prior, 50)).toBe(prior);
  });

  it.skipIf(process.platform === "win32")("probes without signalling: a live member is a survivor, a dead one is gone", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const pid = child.pid as number;
    const prior: Termination = { outcome: "unknown", survivors: 0, method: "process-group", members: [{ pid }], group: false };
    try {
      expect(await retryTermination(pid, prior, 50)).toMatchObject({ outcome: "survivors", survivors: 1, members: [{ pid }] });
      expect(() => process.kill(pid, 0), "the probe did not kill it").not.toThrow();
    } finally {
      const ended = new Promise<void>((r) => child.once("close", () => r()));
      child.kill("SIGKILL");
      await ended;
    }
    expect(await retryTermination(pid, prior, 50)).toMatchObject({ outcome: "gone", survivors: 0 });
  });
});
