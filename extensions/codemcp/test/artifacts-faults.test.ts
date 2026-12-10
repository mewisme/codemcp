// The artifact store under injected faults: storage that cannot be created, a file that disappears, handles that die at random
// moments across several writers sharing one budget. Whatever happens, the books balance (reserved bytes are exactly the bytes
// on disk), no budget is exceeded, nothing throws into the run that produced the output, and a read error never shows a path.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ExecutionEnvelope } from "@codemcp/protocol";
import { ArtifactStore } from "../src/workspace/artifacts.js";

vi.setConfig({ testTimeout: 60_000 });
const base = mkdtempSync(join(tmpdir(), "cm-artfault-"));
afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* handles may linger on Windows */ } });

let n = 0;
const env = (caller = "alice"): ExecutionEnvelope => ({ requestId: "r", operationId: `o-${++n}`, callerId: caller, windowInstanceId: "w", activationGeneration: 1, tool: "run_command", args: {} } as unknown as ExecutionEnvelope);
const big = (kb: number): string => "q".repeat(kb * 1024);
const fresh = (): string => { const d = join(base, `s${++n}`); mkdirSync(d, { recursive: true }); return d; };
const filesOf = (root: string): string[] => readdirSync(root).flatMap((h) => readdirSync(join(root, h)).map((f) => join(root, h, f)));
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
interface Injectable { handle: { close(): Promise<void> } | undefined }

describe("artifact store under faults", () => {
  it("storage that cannot be created fails the artifact, not the run, and holds no budget", async () => {
    const blocked = join(base, "blocked");
    writeFileSync(blocked, "a file where the private directory should be");
    const store = new ArtifactStore(blocked);
    const w = store.writer(env(), "command");
    expect(() => { w.write(big(300)); w.write(big(300)); }).not.toThrow();
    await expect(w.end()).resolves.toBeUndefined();
    expect(w.unavailable).toBe(true);
    expect(w.describe()).toMatchObject({ state: "failed", bytes: 0 });
    expect(store.stats().reservedBytes).toBe(0);
  });

  it("a file that disappears before it is read gives a typed error that names no path, and the store stays usable", async () => {
    const root = fresh();
    const store = new ArtifactStore(root);
    const w = store.writer(env(), "command");
    w.write(big(300));
    await w.end();
    const d = w.describe()!;
    for (const f of filesOf(root)) rmSync(f, { force: true });
    const err = await store.read(env(), d.id, 0, 1000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message), "no absolute path in the message").not.toContain(root);
    expect((err as { code?: string }).code ?? "", "a typed protocol error, not a raw ENOENT").not.toBe("ENOENT");
    const w2 = store.writer(env(), "command");
    w2.write(big(300));
    await w2.end();
    expect(w2.describe()).toMatchObject({ state: "ready" });
    await expect(store.read(env(), w2.describe()!.id, 0, 10)).resolves.toMatchObject({ text: "qqqqqqqqqq" });
  });

  it("random handle failures across concurrent writers: the books balance, no budget is exceeded, the stored part is a faithful prefix", async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const r = rng(seed);
      const root = fresh();
      const maxTotal = 600 * 1024;
      const store = new ArtifactStore(root, { inlineBytes: 1024, maxArtifactBytes: 400 * 1024, maxTotalBytes: maxTotal, maxArtifacts: 6 });
      const writers = Array.from({ length: 3 + Math.floor(r() * 3) }, (_, i) => ({ w: store.writer(env(`c${i}`), "command"), sent: "", kill: r() < 0.5 ? Math.floor(r() * 6) : -1 }));
      for (let round = 0; round < 8; round++) {
        for (const x of writers) {
          const chunk = `${String.fromCodePoint(0x41 + Math.floor(r() * 20))}é日`.repeat(Math.floor(r() * 120_000 / 4));
          x.w.write(chunk);
          x.sent += chunk;
          expect(store.stats().reservedBytes).toBeLessThanOrEqual(maxTotal);
          if (round === x.kill) await (x.w as unknown as Injectable).handle?.close().catch(() => undefined);
        }
        await new Promise((res) => setTimeout(res, 5));
      }
      for (const x of writers) await expect(x.w.end(), `seed ${seed}`).resolves.toBeUndefined();
      const files = filesOf(root);
      const onDisk = files.reduce((s, f) => s + statSync(f).size, 0);
      expect(store.stats().reservedBytes, `seed ${seed}: reserved bytes are exactly the bytes on disk`).toBe(onDisk);
      expect(onDisk).toBeLessThanOrEqual(maxTotal);
      expect(store.stats().artifacts).toBeLessThanOrEqual(6);
      for (const x of writers) {
        const d = x.w.describe();
        if (d === undefined) continue;
        const f = files.find((p) => p.endsWith(d.id));
        if (f === undefined) continue; // dropped by the store's limits: gone, and said so when read
        expect(statSync(f).size, `seed ${seed}: bytes reported = bytes stored`).toBe(d.bytes);
        const page = await store.read(env(`c${writers.indexOf(x)}`), d.id, 0, 64 * 1024);
        expect(Buffer.byteLength(page.text), "a page is a faithful prefix of what was sent").toBeLessThanOrEqual(d.bytes);
        expect(x.sent.startsWith(page.text), `seed ${seed}`).toBe(true);
      }
      store.dispose();
      expect(existsSync(root) ? filesOf(root) : []).toEqual([]);
    }
  });
});
