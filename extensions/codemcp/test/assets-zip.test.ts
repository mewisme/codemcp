import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractZip, inspectZip, type ExtractLimits } from "../src/workspace/assets/zip.js";
import { buildZip, type ZipEntry } from "./support/assets-fixture.js";

const LIMITS: ExtractLimits = { maxEntries: 16, maxEntryBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024, maxPathLength: 100, maxDepth: 4, maxRatio: 200 };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cm-zip-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

async function run(entries: ZipEntry[], limits: Partial<ExtractLimits> = {}, root = "r") {
  const archive = join(dir, "a.zip");
  writeFileSync(archive, buildZip(entries));
  const dest = join(dir, "out");
  return extractZip(archive, dest, { limits: { ...LIMITS, ...limits }, root, executables: new Set(["bin/tool"]) });
}
const rejects = (entries: ZipEntry[], limits?: Partial<ExtractLimits>, root?: string) => expect(run(entries, limits, root)).rejects.toMatchObject({ code: "unsafe_archive" });
const file = (name: string, data = "x"): ZipEntry => ({ name, data: Buffer.from(data) });

describe("safe zip extraction", () => {
  it("extracts the expected layout, strips the root and sets explicit permissions", async () => {
    const r = await run([{ name: "r/", type: "dir" }, { name: "r/bin/", type: "dir" }, { ...file("r/bin/tool", "program"), mode: 0o777 }, file("r/readme.txt", "hi"), { name: "r/empty", data: Buffer.alloc(0), method: 0 }]);
    expect(r.files.sort()).toEqual(["bin/tool", "empty", "readme.txt"]);
    expect(readFileSync(join(dir, "out", "bin", "tool"), "utf8")).toBe("program");
    expect(existsSync(join(dir, "out", "r"))).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "out", "bin", "tool")).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "out", "readme.txt")).mode & 0o777).toBe(0o600);
    }
  });

  it("blames the disk, not the archive, when a file cannot be written", async () => {
    mkdirSync(join(dir, "out", "bin"), { recursive: true });
    writeFileSync(join(dir, "out", "bin", "tool"), "in the way"); // the exclusive create fails, as a full or blocked disk would
    await expect(run([file("r/bin/tool", "program")])).rejects.toMatchObject({ code: "storage", message: expect.stringContaining("free space") });
  });

  it("refuses traversal, absolute, drive, backslash and non-normalised names before writing anything", async () => {
    for (const name of ["r/../evil", "../evil", "/abs/evil", "r/a/../../../evil", "C:/evil", "r\\evil", "r/./x", "r//x", "r/CON", "r/x.", "r/a:b"]) {
      await rejects([file(name)]);
      expect(existsSync(join(dir, "out")), name).toBe(false);
    }
  });

  it("refuses entries outside the trusted root directory", async () => {
    await rejects([file("other/bin/tool")]);
    await rejects([file("toplevel.txt")]);
  });

  it("refuses symbolic links, fifos and DOS reparse points", async () => {
    await rejects([{ name: "r/link", type: "symlink", data: Buffer.from("/etc/passwd") }]);
    await rejects([{ name: "r/pipe", type: "fifo" }]);
    await rejects([{ ...file("r/junction"), host: 0, dosAttrs: 0x400 }]);
  });

  it("refuses duplicates, case-insensitive duplicates, and a file used as a directory", async () => {
    await rejects([file("r/a"), file("r/a")]);
    await rejects([file("r/a"), file("r/A")]);
    await rejects([file("r/a"), file("r/a/b")]);
  });

  it("enforces entry count, path length, depth and declared sizes", async () => {
    await rejects([file("r/a"), file("r/b"), file("r/c")], { maxEntries: 2 });
    await rejects([file(`r/${"d".repeat(120)}`)]);
    await rejects([file("r/a/b/c/d/e/f/g")], { maxDepth: 3 });
    await rejects([file("r/big", "y".repeat(2000))], { maxEntryBytes: 1000 });
    await rejects([file("r/a", "y".repeat(900)), file("r/b", "y".repeat(900))], { maxTotalBytes: 1500 });
  });

  it("stops a decompression bomb by its real output, not its header", async () => {
    // header claims 10 bytes; the stream inflates to 1 MiB of zeros
    await rejects([{ ...file("r/bomb", ""), data: Buffer.alloc(1024 * 1024), lieUsize: 10 }]);
    expect(existsSync(join(dir, "out", "bomb"))).toBe(false);
    // honest header, absurd ratio
    await rejects([{ ...file("r/zeros", ""), data: Buffer.alloc(4_000_000) }], { maxEntryBytes: 10_000_000, maxTotalBytes: 10_000_000, maxRatio: 10 });
    // honest sizes, over the aggregate cap only when all files are counted
    await rejects([{ ...file("r/one", ""), data: Buffer.from("a".repeat(900)), method: 0 }, { ...file("r/two", ""), data: Buffer.from("b".repeat(900)), method: 0 }], { maxTotalBytes: 1500 });
  });

  it("detects a corrupted entry by checksum and leaves no half file", async () => {
    const stored = buildZip([{ ...file("r/data", "important-bytes-here"), method: 0 }]);
    const at = stored.indexOf("important-bytes-here");
    stored[at] = stored[at]! ^ 0xff;
    writeFileSync(join(dir, "a.zip"), stored);
    await expect(extractZip(join(dir, "a.zip"), join(dir, "out"), { limits: LIMITS, root: "r", executables: new Set() })).rejects.toMatchObject({ code: "unsafe_archive" });
    expect(existsSync(join(dir, "out", "data"))).toBe(false);
    expect(readdirSync(join(dir, "out"))).toEqual([]);
  });

  it("rejects a file that is not a zip", async () => {
    writeFileSync(join(dir, "g.zip"), Buffer.from("not a zip at all, just text".repeat(5)));
    await expect(extractZip(join(dir, "g.zip"), join(dir, "o2"), { limits: LIMITS, root: "r", executables: new Set() })).rejects.toMatchObject({ code: "unsafe_archive" });
  });
});

describe("archives with no top-level directory", () => {
  const flat = (entries: ZipEntry[], over: { keepExecutableBit?: boolean; onProgress?: (w: number, t: number) => void; limits?: ExtractLimits } = {}) => {
    writeFileSync(join(dir, "f.zip"), buildZip(entries));
    return extractZip(join(dir, "f.zip"), join(dir, "flat"), { limits: over.limits ?? LIMITS, root: "", executables: new Set(["prog"]), ...over });
  };

  it("extracts entries as they are named, with directories, and refuses the same escapes", async () => {
    const r = await flat([file("prog", "p"), { name: "fonts/", type: "dir" }, file("fonts/a.ttf", "font"), { name: "Camoufox.app/Contents/MacOS/with space", data: Buffer.from("x") }]);
    expect(r.files.sort()).toEqual(["Camoufox.app/Contents/MacOS/with space", "fonts/a.ttf", "prog"]);
    expect(readFileSync(join(dir, "flat", "fonts", "a.ttf"), "utf8")).toBe("font");
    for (const name of ["../evil", "/abs", "a/../../evil", "C:/x", "a\\b", "trail./x"]) {
      await expect(flat([file(name)]), name).rejects.toMatchObject({ code: "unsafe_archive" });
      expect(existsSync(join(dir, "evil"))).toBe(false);
      rmSync(join(dir, "flat"), { recursive: true, force: true });
    }
  });

  it("gives the owner-execute bit only to files the archive marks executable, and only when asked", async () => {
    await flat([file("prog"), { ...file("helper"), mode: 0o755 }, { ...file("setuid"), mode: 0o4755 }, { ...file("data"), mode: 0o664 }], { keepExecutableBit: true });
    if (process.platform !== "win32") {
      const mode = (n: string): number => statSync(join(dir, "flat", n)).mode & 0o7777;
      expect([mode("prog"), mode("helper"), mode("setuid"), mode("data")]).toEqual([0o700, 0o700, 0o700, 0o600]);
    }
    rmSync(join(dir, "flat"), { recursive: true, force: true });
    await flat([{ ...file("helper"), mode: 0o755 }]);
    if (process.platform !== "win32") expect(statSync(join(dir, "flat", "helper")).mode & 0o777).toBe(0o600);
  });

  it("reports unpacking progress up to the declared total", async () => {
    const ticks: [number, number][] = [];
    const big = Buffer.from(Array.from({ length: 9 * 1024 * 1024 }, (_, i) => (i * 31) & 255));
    const r = await flat([{ ...file("big", ""), data: big, method: 0 }, file("small", "s")], { onProgress: (w, t) => ticks.push([w, t]), limits: { ...LIMITS, maxEntryBytes: 16 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024 } });
    expect(r.totalBytes).toBe(big.length + 1);
    expect(ticks.length).toBeGreaterThan(1);
    expect(ticks.at(-1)).toEqual([big.length + 1, big.length + 1]);
    for (let i = 1; i < ticks.length; i++) expect(ticks[i]![0]).toBeGreaterThanOrEqual(ticks[i - 1]![0]);
  }, 30_000);

  it("validates without writing: counts what is there and refuses what extraction would refuse", async () => {
    writeFileSync(join(dir, "i.zip"), buildZip([file("prog", "p"), { name: "d/", type: "dir" }, file("d/x", "xx")]));
    const o = { limits: { ...LIMITS, maxEntries: 100 }, root: "", executables: new Set<string>() };
    expect(await inspectZip(join(dir, "i.zip"), o)).toEqual({ entries: 3, files: 2, declaredBytes: 3 });
    writeFileSync(join(dir, "h.zip"), buildZip([file("prog"), { name: "l", type: "symlink", data: Buffer.from("/etc") }]));
    await expect(inspectZip(join(dir, "h.zip"), o)).rejects.toMatchObject({ code: "unsafe_archive" });
    expect(existsSync(join(dir, "out"))).toBe(false);
  });
});
