import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetError } from "../../src/workspace/assets/errors.js";
import { createAssetManager } from "../../src/workspace/assets/index.js";
import type { AssetManager, AssetManagerDeps } from "../../src/workspace/assets/manager.js";
import type { HostFacts } from "../../src/workspace/assets/target.js";
import { FakeGithub } from "./assets-fixture.js";

export const LINUX_GLIBC: HostFacts = { platform: "linux", arch: "x64", glibc: true, avx2: true };

/** The fixture program is "healthy" when it still starts with the marker the fixture archives carry. */
export const fixtureSmoke = async ({ executable }: { executable: string }): Promise<void> => {
  if (!readFileSync(executable).toString().startsWith("CODEMCP-FIXTURE-OK")) throw new AssetError("smoke_failed", "the installed program failed its health check");
};

export interface Env {
  dir: string;
  root: string;
  gh: FakeGithub;
  clock: { t: number };
  mgr: AssetManager;
  smokeCalls: string[];
  make(over?: Partial<AssetManagerDeps>): AssetManager;
  cleanup(): void;
}

export function setupEnv(over: Partial<AssetManagerDeps> = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), "cm-assets-"));
  const root = join(dir, "assets");
  const gh = new FakeGithub();
  const clock = { t: 1_800_000_000_000 };
  const smokeCalls: string[] = [];
  const make = (o: Partial<AssetManagerDeps> = {}): AssetManager =>
    createAssetManager({
      root,
      transport: gh.transport,
      host: () => LINUX_GLIBC,
      now: () => clock.t,
      smokeTests: { bun: async (c) => { smokeCalls.push(c.executable); await fixtureSmoke(c); } },
      retry: { attempts: 3, baseMs: 1, maxMs: 2, sleep: async () => undefined, random: () => 0 },
      lockTimeoutMs: 5_000,
      ...over,
      ...o,
    });
  const mgr = make();
  return { dir, root, gh, clock, mgr, smokeCalls, make, cleanup: () => { mgr.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}
