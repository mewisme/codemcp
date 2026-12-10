import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractZip, type ExtractLimits } from "../src/workspace/assets/zip.js";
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

describe("safe zip extraction (ASM-06)", () => {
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
