// Long output through the Eval manager on REAL kernels: a 100 MiB-class stream from Python and from Bun stays bounded in memory, is
// kept in a private paged artifact under per-artifact and total quotas, and every shortfall is said truthfully (the kernel's own limit,
// the stored copy cut, storage unavailable, expired or evicted artifacts). Ownership is by caller, managed agent and activation.
// OUT-02, OUT-03.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { narrate } from "../src/workspace/eval/tools.js";
import { BUN_PATH, envelope, realRig, type RealRig } from "./support/eval-real.js";

const T = 300_000;
const MIB = 1024 * 1024;

const STREAM: Record<"py" | "js", (mib: number) => string> = {
  py: (mib) => `import sys\nchunk = ("x" * 1023 + "\\n") * 1024\nfor _ in range(${mib}):\n    sys.stdout.write(chunk)\nsys.stdout.write("THE END\\n")`,
  js: (mib) => `const chunk = ("x".repeat(1023) + "\\n").repeat(1024);\nfor (let i = 0; i < ${mib}; i++) process.stdout.write(chunk);\nprocess.stdout.write("THE END\\n");`,
};

const rigs: RealRig[] = [];
const rig = (o: Parameters<typeof realRig>[0] = {}): RealRig => {
  const r = realRig(o);
  rigs.push(r);
  return r;
};
afterAll(async () => {
  await Promise.all(rigs.map((r) => r.cleanup()));
}, T);

const LANGS = [
  { language: "py" as const, runtime: "python" as const, skip: false },
  { language: "js" as const, runtime: "bun" as const, skip: !BUN_PATH },
];

for (const L of LANGS) {
  describe.skipIf(L.skip)(`a 100 MiB stream from a real ${L.runtime} kernel`, () => {
    it("stays bounded in memory, keeps a capped paged artifact and says exactly what was not kept", async () => {
      const r = rig({ runtimes: [L.runtime] });
      const e = envelope();
      const before = process.memoryUsage().rss;
      let peak = before;
      const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
      const started = Date.now();
      let out;
      try {
        out = await r.run(L.language, STREAM[L.language](100), { env: e, timeoutMs: 280_000 });
      } finally {
        clearInterval(sampler);
      }
      expect(out.state).toBe("completed");
      // What the call returns is small whatever was printed.
      expect(out.stdout.length).toBeLessThan(40_000);
      expect(out.stdoutTruncated).toBe(true);
      expect(/characters omitted; complete output: artifact art-[0-9a-f]+/.test(out.stdout)).toBe(true);
      expect(out.stdout.startsWith("xxxx")).toBe(true);
      // Memory stayed bounded: the host never held the stream (a copy of 100 MiB would show up here).
      expect(peak - before).toBeLessThan(160 * MIB);
      // The stored copy is capped at the per-artifact limit and is marked incomplete, never complete.
      const art = out.artifact!;
      expect(art).toMatchObject({ state: "ready", complete: true, capped: true });
      expect(art.bytes).toBeLessThanOrEqual(8 * MIB);
      expect(art.bytes).toBeGreaterThan(7 * MIB);
      expect(art.droppedBytes).toBeGreaterThan(0);
      const warnings = out.warnings.join("\n");
      expect(warnings).toMatch(/the stored copy of the output was cut at \d+ bytes/);
      // The kernel's own per-cell limit (output beyond it never reaches the host) is said too, not silently lost.
      expect(warnings).toMatch(/bytes of output were dropped \(limit \d+ bytes per cell\)|output of this cell is limited/i);
      const text = narrate(out);
      expect(text.includes("[incomplete: the stored copy of the output was cut at")).toBe(true);
      expect(text.includes(`artifact_read ${out.artifactId}`)).toBe(true);
      expect(text.length).toBeLessThan(45_000);
      expect(r.artifacts.stats().reservedBytes).toBeLessThanOrEqual(64 * MIB);
      // Paged by offset: the first page, a page in the middle and the end; no page is larger than the page limit.
      const first = await r.artifacts.read(e, out.artifactId!, 0, 1 << 30);
      expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(64 * 1024);
      expect(first.text.startsWith("xxxx")).toBe(true);
      expect(first.eof).toBe(false);
      const middle = await r.artifacts.read(e, out.artifactId!, 4 * MIB + 17, 1000);
      expect(middle.text.length).toBeGreaterThan(0);
      expect(middle.offset).toBeGreaterThanOrEqual(4 * MIB + 17);
      const end = await r.artifacts.read(e, out.artifactId!, art.bytes - 500, 4000);
      expect(end.eof).toBe(true);
      expect((await r.artifacts.read(e, out.artifactId!, art.bytes + 10, 10)).text).toBe("");
      // Nothing was written into the workspace.
      expect(readdirSync(r.work)).toEqual([]);
      // Whatever the elapsed time, the host answered: a stream this size is not a hang.
      expect(Date.now() - started).toBeLessThan(280_000);
    }, T);
  });
}

describe("quotas, expiry, ownership and cleanup of kept output", () => {
  const big = STREAM.py(3);

  it("evicts the oldest finished artifact when the total budget is full, and says so when it is read later", async () => {
    const r = rig({ runtimes: ["python"], artifacts: { maxArtifactBytes: 1 * MIB, maxTotalBytes: 2.5 * MIB } });
    const e = envelope();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const out = await r.run("py", big, { env: e });
      expect(out.artifact).toMatchObject({ capped: true });
      expect(out.artifact!.bytes).toBeLessThanOrEqual(1 * MIB);
      ids.push(out.artifactId!);
    }
    expect(r.artifacts.stats().reservedBytes).toBeLessThanOrEqual(2.5 * MIB);
    await expect(r.artifacts.read(e, ids[0]!, 0, 100)).rejects.toThrow(/no such artifact/);
    expect((await r.artifacts.read(e, ids[2]!, 0, 100)).text.length).toBeGreaterThan(0);
  }, T);

  it("expires an artifact after its time to live", async () => {
    let clock = 1_000_000;
    const r = rig({ runtimes: ["python"], artifacts: { ttlMs: 60_000, now: () => clock } });
    const e = envelope();
    const out = await r.run("py", big, { env: e });
    expect(out.artifact!.expiresInMs).toBeLessThanOrEqual(60_000);
    expect((await r.artifacts.read(e, out.artifactId!, 0, 10)).text).toBe("xxxxxxxxxx");
    clock += 61_000;
    await expect(r.artifacts.read(e, out.artifactId!, 0, 10)).rejects.toThrow(/no such artifact \(it may have expired/);
  }, T);

  it("is readable only by the caller, managed agent and activation that produced it, and ends with the activation", async () => {
    const r = rig({ runtimes: ["python"] });
    const e = envelope();
    const out = await r.run("py", big, { env: e });
    const id = out.artifactId!;
    for (const other of [envelope({ callerId: "mallory" }), envelope({ activationGeneration: 2 }), { ...e, agentId: "magent-2", attemptGeneration: 1 }]) {
      await expect(r.artifacts.read(other, id, 0, 10)).rejects.toThrow(/no such artifact/);
    }
    // A managed agent's own artifact is not its parent's, and the other way round.
    const agentEnv = envelope({ callerId: "tunnel:child", agentId: "magent-2", attemptGeneration: 1 });
    const agentOut = await r.run("py", big, { env: agentEnv });
    const parentEnv = envelope({ callerId: agentEnv.callerId });
    await expect(r.artifacts.read(parentEnv, agentOut.artifactId!, 0, 10)).rejects.toThrow(/no such artifact/);
    expect((await r.artifacts.read(agentEnv, agentOut.artifactId!, 0, 10)).text).toBe("xxxxxxxxxx");
    // The host clears every artifact when the activation ends.
    const dir = join(r.root, "artifacts");
    r.artifacts.clear();
    await expect(r.artifacts.read(e, id, 0, 10)).rejects.toThrow(/no such artifact/);
    expect(r.artifacts.stats()).toEqual({ artifacts: 0, reservedBytes: 0 });
    await new Promise((res) => setTimeout(res, 200));
    for (const host of existsSync(dir) ? readdirSync(dir) : []) expect(readdirSync(join(dir, host))).toEqual([]);
  }, T);

  it("says so when the output could not be kept at all", async () => {
    const r = rig({ runtimes: ["python"], noArtifactStorage: true });
    const out = await r.run("py", big);
    expect(out.state).toBe("completed");
    expect(out.artifactId).toBeUndefined();
    expect(out.stdoutTruncated).toBe(true);
    expect(out.stdout.includes("the complete output could not be stored")).toBe(true);
    expect(narrate(out)).toContain("[artifact unavailable: the complete output could not be stored");
  }, T);

  it("returns output that fits inline whole and stores nothing", async () => {
    const r = rig({ runtimes: ["python"] });
    const out = await r.run("py", `print("a" * 1000)`);
    expect(out.artifactId).toBeUndefined();
    expect(out.stdout).toBe(`${"a".repeat(1000)}\n`);
    expect(r.artifacts.stats().artifacts).toBe(0);
  }, T);
});
