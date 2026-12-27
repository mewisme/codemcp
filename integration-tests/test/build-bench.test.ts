// scripts/lib/disk-usage.mjs and the pure parts of scripts/build-bench.mjs against disposable
// directories. Nothing here runs cargo.
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

interface Usage {
  files: number;
  logicalBytes: number;
  uniqueBytes: number;
  byProfile: Record<string, number>;
  byCrate: Record<string, number>;
}
interface Disk {
  cargoUsage(targetDir: string): Promise<Usage>;
  freeBytes(path: string): Promise<number>;
}
interface BenchResult {
  label: string;
  cases: Record<string, { wall: { median: number; min: number; max: number }; runs: { linked: number; pdbBytes: number }[] }>;
  sizeAfter: { uniqueBytes: number; files: number };
}
interface Bench {
  summarize(values: number[]): { median: number; min: number; max: number };
  focusedArgs(testsDir: string, name: string): string[];
  report(before: BenchResult, after: BenchResult): string;
  guardedEdit(file: string): { append(suffix: string): void; restore(): void };
  existingAncestor(path: string): string;
}

const scripts = join(import.meta.dirname, "..", "..", "scripts");
const load = async (path: string): Promise<unknown> => import(pathToFileURL(join(scripts, path)).href);
const disk = (await load("lib/disk-usage.mjs")) as Disk;
const bench = (await load("build-bench.mjs")) as Bench;

let dir: string;

function put(path: string, content = "x"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "cm-bench-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("disk usage", () => {
  it("counts hard-linked content once and does not follow junctions", async () => {
    const usageRoot = join(dir, "usage");
    const artifact = put(join(usageRoot, "debug", "deps", "libfoo-0123456789abcdef.rlib"), "1234567890");
    linkSync(artifact, join(usageRoot, "debug", "libfoo.rlib"));
    put(join(dir, "outside", "big.bin"), "y".repeat(1000));
    symlinkSync(join(dir, "outside"), join(usageRoot, "debug", "linked"), "junction");

    const usage = await disk.cargoUsage(usageRoot);
    expect(usage).toMatchObject({ files: 2, logicalBytes: 20, uniqueBytes: 10, byProfile: { debug: 10 } });
    expect((await disk.cargoUsage(join(dir, "missing"))).files).toBe(0);
    expect(await disk.freeBytes(usageRoot)).toBeGreaterThan(0);
  });
});

describe("build benchmark", () => {
  it("summarizes odd and even samples by numeric order", () => {
    expect(bench.summarize([10, 9, 100])).toEqual({ median: 10, min: 9, max: 100 });
    expect(bench.summarize([4, 1, 3, 2])).toEqual({ median: 2.5, min: 1, max: 4 });
  });

  it("never overwrites a source file somebody else changed", () => {
    const source = put(join(dir, "lib.rs"), "original");
    const edit = bench.guardedEdit(source);
    edit.append(" + bench");
    edit.restore();
    expect(readFileSync(source, "utf8")).toBe("original");

    edit.append(" + bench");
    writeFileSync(source, "somebody else");
    expect(() => edit.append(" again")).toThrow(/changed during the benchmark/);
    expect(() => edit.restore()).toThrow(/changed during the benchmark/);
    expect(readFileSync(source, "utf8")).toBe("somebody else");
  });

  it("measures a missing target directory on its closest existing parent", () => {
    expect(bench.existingAncestor(join(dir, "not", "there"))).toBe(dir);
  });

  it("targets a test file whether or not it was grouped into a suite", () => {
    const tests = join(dir, "tests");
    put(join(tests, "alone.rs"));
    put(join(tests, "suite", "main.rs"));
    put(join(tests, "suite", "grouped.rs"));
    expect(bench.focusedArgs(tests, "alone").slice(-2)).toEqual(["--test", "alone"]);
    expect(bench.focusedArgs(tests, "grouped").slice(-3)).toEqual(["--test", "suite", "grouped::"]);
    expect(() => bench.focusedArgs(tests, "absent")).toThrow(/no gateway integration test/);
  });

  it("reports the median change and cases missing on one side", () => {
    const entry = (median: number) => ({ wall: { median, min: median, max: median }, runs: [{ linked: 1, pdbBytes: 0 }] });
    const result = (label: string, cases: BenchResult["cases"]): BenchResult => ({ label, cases, sizeAfter: { uniqueBytes: 2 ** 30, files: 3 } });
    const text = bench.report(result("before", { build: entry(10), gone: entry(1) }), result("after", { build: entry(8) }));
    expect(text).toContain("| build | 10.0 (10.0-10.0) | 8.0 (8.0-8.0) | -20% |");
    expect(text).toContain("| gone | 1.0 (1.0-1.0) | n/a | n/a |");
  });
});
