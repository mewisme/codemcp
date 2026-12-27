// scripts/cargo-cache.mjs against disposable target directories. Nothing here touches the real target/ or runs cargo.
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

interface Plan {
  id: string;
  candidates: { path: string; reason: string; bytes: number }[];
  refused: { path: string; reason: string }[];
  unproven: Record<string, number>;
  variants: { owner: string; target: string; count: number }[];
  reclaimableBytes: number;
}
interface Metadata {
  workspace_root: string;
  workspace_members: string[];
  packages: { id: string; name: string; targets: { name: string; kind: string[] }[] }[];
}
interface Result {
  removed: string[];
  failed: { path: string; reason: string }[];
}
interface Cache {
  advise(bytes: number): { level: string };
  buildPlan(options: { targetDir: string; metadata: Metadata }): Promise<Plan>;
  executePlan(options: { targetDir: string; metadata: Metadata; planId: string; running: () => Promise<string[]>; remove?: (path: string) => Promise<void>; recheckMs?: number }): Promise<Result>;
  cleanArgs(metadata: Metadata, selection: { packages?: string[]; profile?: string }): string[];
  confirmedClean(options: { args: string[]; targetDir: string; workspaceRoot: string; cargo: (args: string[]) => Promise<void>; ask: (question: string) => Promise<string>; running: () => Promise<string[]> }): Promise<boolean>;
}

const scripts = join(import.meta.dirname, "..", "..", "scripts");
const load = async (path: string): Promise<unknown> => import(pathToFileURL(join(scripts, path)).href);
const cache = (await load("lib/cargo-cache.mjs")) as Cache;

const idle = async (): Promise<string[]> => [];

let dir: string;
let workspace: string;
let target: string;
let metadata: Metadata;

function put(path: string, content = "x"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** A Cargo 1.101 unit directory recording `stem`, e.g. `test-integration-test-old`. */
function unit(pkg: string, hash: string, stem: string, output = "artifact"): string {
  const path = join(target, "debug", "build", pkg, hash.padStart(16, "0"));
  for (const name of [stem, `${stem}.json`, `dep-${stem}`, "invoked.timestamp"]) put(join(path, "fingerprint", name));
  put(join(path, "out", `${stem}.bin`), output);
  return path;
}

function incremental(name: string): string {
  const path = join(target, "debug", "incremental", name);
  put(join(path, "s-abc-def-ghi", "dep-graph.bin"), "graph");
  put(join(path, "s-abc-def.lock"), "");
  return path;
}

const plan = (): Promise<Plan> => cache.buildPlan({ targetDir: target, metadata });
const execute = (planId: string): Promise<Result> => cache.executePlan({ targetDir: target, metadata, planId, running: idle });
const paths = (items: { path: string }[]): string[] => items.map((item) => item.path);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "cm-cache-")));
  workspace = join(dir, "ws");
  target = join(workspace, "target");
  put(join(target, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
  metadata = {
    workspace_root: workspace,
    workspace_members: ["gw"],
    packages: [
      { id: "gw", name: "gateway", targets: [{ name: "gateway", kind: ["lib"] }, { name: "current", kind: ["test"] }] },
      { id: "dep", name: "serde", targets: [{ name: "serde", kind: ["lib"] }] },
    ],
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("prune", () => {
  it("removes only proven obsolete directories, exactly as the dry run listed them, once", async () => {
    const removed = unit("gateway", "1", "test-integration-test-old");
    const kept = [unit("gateway", "2", "test-integration-test-current"), unit("gateway", "3", "test-integration-test-current"), unit("gateway", "4", "lib-gateway"), unit("serde", "5", "test-integration-test-old")];
    const orphan = incremental("old-1abc");
    kept.push(incremental("current-1abc"), incremental("serde-1abc"));

    const reviewed = await plan();
    expect(paths(reviewed.candidates)).toEqual(["debug/build/gateway/0000000000000001", "debug/incremental/old-1abc"]);
    expect(reviewed.variants).toMatchObject([{ owner: "gateway", target: "test-integration-test-current", count: 2 }]);
    expect(existsSync(removed)).toBe(true);

    const result = await execute(reviewed.id);
    expect(result).toMatchObject({ removed: paths(reviewed.candidates), failed: [] });
    expect([removed, orphan].map((path) => existsSync(path))).toEqual([false, false]);
    expect(kept.every((path) => existsSync(path))).toBe(true);

    const again = await plan();
    expect(again.candidates).toEqual([]);
    expect((await execute(again.id)).removed).toEqual([]);
  });

  it("does not count or destroy content that survives through a hard link", async () => {
    const path = unit("gateway", "1", "test-integration-test-old", "linked artifact");
    const uplifted = join(target, "debug", "old.exe");
    linkSync(join(path, "out", "test-integration-test-old.bin"), uplifted);

    const reviewed = await plan();
    const [candidate] = reviewed.candidates;
    expect(reviewed.reclaimableBytes).toBe((candidate?.bytes ?? 0) - "linked artifact".length);
    await execute(reviewed.id);
    expect(readFileSync(uplifted, "utf8")).toBe("linked artifact");
  });

  it("never follows a junction out of a candidate, a package directory or the target directory", async () => {
    const outside = put(join(dir, "outside", "precious.txt"), "precious");
    const holding = unit("gateway", "1", "test-integration-test-old");
    symlinkSync(dirname(outside), join(holding, "out", "link"), "junction");
    mkdirSync(join(target, "debug", "build", "other"), { recursive: true });
    symlinkSync(dirname(outside), join(target, "debug", "build", "other", "0000000000000002"), "junction");
    mkdirSync(join(target, "debug", "incremental"), { recursive: true });
    symlinkSync(dirname(outside), join(target, "debug", "incremental", "gone-1abc"), "junction");

    const reviewed = await plan();
    expect(reviewed.candidates).toEqual([]);
    expect(paths(reviewed.refused).sort()).toEqual(["debug/build/gateway/0000000000000001", "debug/build/other/0000000000000002", "debug/incremental/gone-1abc"]);
    await execute(reviewed.id);
    expect(readFileSync(outside, "utf8")).toBe("precious");

    symlinkSync(dirname(outside), join(target, "debug", "build", "linked"), "junction");
    await expect(plan()).rejects.toThrow(/unrecognized layout|linked/);

    renameSync(target, join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), target, "junction");
    await expect(plan()).rejects.toThrow(/linked/);
  });

  it("refuses a candidate holding a file symlink", async ({ skip }) => {
    const outside = put(join(dir, "outside.txt"), "precious");
    const path = unit("gateway", "1", "test-integration-test-old");
    try {
      symlinkSync(outside, join(path, "out", "link.txt"), "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") skip();
      throw error;
    }
    const reviewed = await plan();
    expect(reviewed.candidates).toEqual([]);
    expect(paths(reviewed.refused)).toEqual(["debug/build/gateway/0000000000000001"]);
  });

  it("refuses a shared or redirected target directory and layouts it does not know", async () => {
    unit("gateway", "1", "test-integration-test-old");
    const shared = join(dir, "shared");
    put(join(shared, "CACHEDIR.TAG"));
    await expect(cache.buildPlan({ targetDir: shared, metadata })).rejects.toThrow(/shared or redirected/);

    mkdirSync(join(target, "debug", ".fingerprint"));
    await expect(plan()).rejects.toThrow(/unrecognized layout/);
    rmSync(join(target, "debug", ".fingerprint"), { recursive: true });

    mkdirSync(join(target, "debug", "build", "gateway", "notes"));
    await expect(plan()).rejects.toThrow(/unrecognized layout/);
    rmSync(join(target, "debug", "build", "gateway", "notes"), { recursive: true });

    rmSync(join(target, "CACHEDIR.TAG"));
    await expect(plan()).rejects.toThrow(/CACHEDIR\.TAG/);
  });

  it("leaves unexpected files and unprovable units alone", async () => {
    put(join(unit("gateway", "1", "test-integration-test-old"), "notes.md"));
    put(join(incremental("old-1abc"), "notes.md"));
    put(join(target, "debug", "build", "gateway", "0000000000000002", "fingerprint", "invoked.timestamp"));
    unit("gateway", "3", "doc-lib-gateway");

    const reviewed = await plan();
    expect(reviewed.candidates).toEqual([]);
    expect(paths(reviewed.refused).sort()).toEqual(["debug/build/gateway/0000000000000001", "debug/incremental/old-1abc"]);
    expect(reviewed.unproven).toEqual({ "no recorded target": 1, "unrecognized fingerprint": 1 });
  });

  it("refuses directories holding files tracked by git", async () => {
    const path = unit("gateway", "1", "test-integration-test-old");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["add", "-f", join(path, "out", "test-integration-test-old.bin")], { cwd: workspace });

    const reviewed = await plan();
    expect(reviewed.candidates).toEqual([]);
    expect(reviewed.refused).toMatchObject([{ reason: expect.stringContaining("tracked") }]);
  });

  it("removes nothing when the plan went stale or a build is running", async () => {
    const path = unit("gateway", "1", "test-integration-test-old");
    const reviewed = await plan();

    await expect(cache.executePlan({ targetDir: target, metadata, planId: reviewed.id, running: async () => ["rustc"] })).rejects.toThrow(/build is running/);
    put(join(path, "out", "late.bin"));
    await expect(execute(reviewed.id)).rejects.toThrow(/plan changed/);
    expect(existsSync(path)).toBe(true);
  });

  it("reports what it already removed when a build starts partway through", async () => {
    const first = unit("gateway", "1", "test-integration-test-old");
    const second = unit("gateway", "2", "test-integration-test-old");
    const reviewed = await plan();
    let checks = 0;
    const result = await cache.executePlan({ targetDir: target, metadata, planId: reviewed.id, recheckMs: 0, running: async () => (++checks > 2 ? ["cargo"] : []) });

    expect(result).toMatchObject({ removed: ["debug/build/gateway/0000000000000001"], failed: [{ path: "debug/build/gateway/0000000000000002", reason: expect.stringContaining("build is running") }] });
    expect([existsSync(first), existsSync(second)]).toEqual([false, true]);
  });

  it("keeps a unit rewritten at the same size while earlier ones were being removed", async () => {
    unit("gateway", "1", "test-integration-test-old");
    const second = unit("gateway", "2", "test-integration-test-old");
    const reviewed = await plan();
    const rewritten = join(second, "out", "test-integration-test-old.bin");
    const result = await cache.executePlan({
      targetDir: target,
      metadata,
      planId: reviewed.id,
      running: idle,
      remove: async (trash) => {
        rmSync(trash, { recursive: true });
        writeFileSync(rewritten, "ARTIFACT");
        const later = new Date(Date.now() + 60_000);
        utimesSync(rewritten, later, later);
      },
    });

    expect(result.failed).toMatchObject([{ path: "debug/build/gateway/0000000000000002" }]);
    expect(readFileSync(rewritten, "utf8")).toBe("ARTIFACT");
  });

  it("finishes an interrupted removal on the next run", async () => {
    const path = unit("gateway", "1", "test-integration-test-old");
    const reviewed = await plan();
    const interrupted = await cache.executePlan({
      targetDir: target,
      metadata,
      planId: reviewed.id,
      running: idle,
      remove: async (trash) => {
        rmSync(join(trash, "fingerprint"), { recursive: true });
        throw new Error("interrupted");
      },
    });
    expect(interrupted).toMatchObject({ removed: [], failed: [{ reason: "interrupted" }] });
    expect(existsSync(path)).toBe(false);

    const resumed = await plan();
    expect(resumed.candidates).toMatchObject([{ reason: "interrupted-removal" }]);
    expect((await execute(resumed.id)).removed).toEqual(paths(resumed.candidates));
    expect((await plan()).candidates).toEqual([]);
  });
});

describe("clean and advice", () => {
  it("never describes a full clean and runs only what was typed back", async () => {
    expect(() => cache.cleanArgs(metadata, { packages: [] })).toThrow(/select what to clean/);
    expect(() => cache.cleanArgs(metadata, { packages: ["nope"] })).toThrow(/unknown package/);
    const args = cache.cleanArgs(metadata, { packages: ["gateway"], profile: "dev" });
    expect(args).toEqual(["clean", "-p", "gateway", "--profile", "dev"]);

    const ran: string[][] = [];
    const run = (answer: string, targetDir = target) => cache.confirmedClean({ args, targetDir, workspaceRoot: workspace, running: idle, ask: async () => answer, cargo: async (given) => void ran.push(given) });
    await expect(run("cargo clean -p gateway --profile dev", join(dir, "shared"))).rejects.toThrow(/shared or redirected/);
    expect(ran).toEqual([]);
    expect(await run("y")).toBe(false);
    expect(ran).toEqual([[...args, "--dry-run"]]);
    expect(await run("cargo clean -p gateway --profile dev")).toBe(true);
    expect(ran.at(-1)).toEqual(args);
  });

  it("rejects stray words and options instead of widening the selection", () => {
    for (const args of [["clean", "gateway", "--profile", "dev"], ["clean", "--dry-run", "--profile", "dev"], ["prune", "--profile", "dev"]]) {
      expect(() => execFileSync(process.execPath, [join(scripts, "cargo-cache.mjs"), ...args], { stdio: "pipe" })).toThrow(/usage:/);
    }
  });

  it("advises by size only", () => {
    const GiB = 2 ** 30;
    expect([29, 30, 50, 51, 80, 81].map((size) => cache.advise(size * GiB).level)).toEqual(["keep", "report", "report", "propose", "propose", "urgent"]);
  });
});
