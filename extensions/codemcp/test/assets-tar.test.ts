// The `.tar.gz` extractor (hostile archives included), the Python asset through the real Asset Manager against a scripted GitHub,
// and when the Python backend falls back to that download.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PYTHON } from "../src/workspace/assets/index.js";
import { extractTarGz, type TarOptions } from "../src/workspace/assets/tar.js";
import { createPythonBackend, pythonResolverFromAssets, type ManagedPython } from "../src/workspace/eval/python/index.js";
import { fixtureSmoke, setupEnv } from "./support/assets-env.js";
import { GOOD_BINARY, type FixtureRelease } from "./support/assets-fixture.js";

interface TarEntry { name: string; data?: Buffer; type?: string; link?: string; mode?: number; size?: number }

function header(e: TarEntry, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(e.name, 0, 100);
  h.write(`${(e.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write(e.type ?? "0", 156);
  if (e.link !== undefined) h.write(e.link, 157, 100);
  h.write("ustar\u000000", 257);
  h.fill(" ", 148, 156);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}

function tarGz(entries: TarEntry[], tail: Buffer = Buffer.alloc(1024)): Buffer {
  const parts = entries.flatMap((e) => {
    const data = e.data ?? Buffer.alloc(0);
    return [header(e, e.size ?? data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...parts, tail]));
}

const pax = (key: string, value: string): Buffer => {
  const body = ` ${key}=${value}\n`;
  let n = body.length + 1;
  while (String(n).length + body.length !== n) n = String(n).length + body.length;
  return Buffer.from(`${n}${body}`);
};

const LIMITS = { maxEntries: 32, maxEntryBytes: 64 * 1024, maxTotalBytes: 128 * 1024, maxPathLength: 200, maxDepth: 4, maxRatio: 200 };
const file = (name: string, data = Buffer.from("x"), mode?: number): TarEntry => ({ name, data, ...(mode === undefined ? {} : { mode }) });
const link = (name: string, target: string): TarEntry => ({ name, type: "2", link: target });

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cm-tar-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const extract = (bytes: Buffer, over: Partial<TarOptions> = {}) => {
  const archive = join(dir, "a.tar.gz");
  writeFileSync(archive, bytes);
  return extractTarGz(archive, join(dir, "out"), { limits: LIMITS, root: "python", executables: new Set(["bin/python3"]), ...over });
};

describe("extracting a gzipped tar", () => {
  it("strips the root, writes files and honours long names from pax and GNU records", async () => {
    const r = await extract(tarGz([
      { name: "python/", type: "5" },
      file("python/bin/python3", GOOD_BINARY, 0o755),
      { name: "pax", type: "x", data: pax("path", "python/lib/from-pax.py") },
      file("python/short"),
      { name: "gnu", type: "L", data: Buffer.from("python/lib/from-gnu.py\0") },
      file("python/short2"),
    ]));
    expect(r.files).toEqual(["bin/python3", "lib/from-pax.py", "lib/from-gnu.py"]);
    expect(readFileSync(join(dir, "out", "bin", "python3")).equals(GOOD_BINARY)).toBe(true);
    expect(r.totalBytes).toBe(GOOD_BINARY.length + 2);
    if (process.platform !== "win32") expect(lstatSync(join(dir, "out", "bin", "python3")).mode & 0o777).toBe(0o700);
  });

  it("blames the disk, not the archive, when a file cannot be written", async () => {
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out", "a"), "in the way");
    await expect(extract(tarGz([file("python/a")]))).rejects.toMatchObject({ code: "storage", message: expect.stringContaining("free space") });
  });

  const hostile: [string, TarEntry[]][] = [
    ["a parent path", [file("python/../evil")]],
    ["an absolute path", [file("/etc/passwd")]],
    ["a drive path", [file("C:/evil")]],
    ["a backslash path", [file("python\\..\\evil")]],
    ["a device name", [file("python/nul")]],
    ["an entry outside the root", [file("other/x")]],
    ["a traversal hidden in a pax record", [{ name: "pax", type: "x", data: pax("path", "python/../../evil") }, file("python/x")]],
    ["a hard link", [file("python/a"), { name: "python/b", type: "1", link: "python/a" }]],
    ["a device", [{ name: "python/dev", type: "3" }]],
    ["a fifo", [{ name: "python/fifo", type: "6" }]],
    ["an absolute link", [file("python/a"), link("python/l", "/etc/passwd")]],
    ["a link above the root", [file("python/a"), link("python/l", "../a")]],
    ["a link that escapes through another link", [{ name: "python/d/e/", type: "5" }, link("python/d/up", "e/.."), link("python/l", "d/up/../..")]],
    ["a link loop", [file("python/a"), link("python/x", "y"), link("python/y", "x")]],
    ["a dangling link", [file("python/a"), link("python/l", "missing")]],
    ["a file below a link", [{ name: "python/d/", type: "5" }, link("python/l", "d"), file("python/l/x")]],
    ["a file below a file", [file("python/a"), file("python/a/b")]],
    ["a duplicate", [file("python/a"), file("python/a")]],
    ["names differing only in case", [file("python/a"), file("python/A")]],
    ["too deep a path", [file("python/a/b/c/d/e/f")]],
    ["an oversized file", [file("python/big", Buffer.alloc(65 * 1024, 1))]],
    ["too much in total", [file("python/a", Buffer.alloc(60 * 1024, 1)), file("python/b", Buffer.alloc(60 * 1024, 1)), file("python/c", Buffer.alloc(60 * 1024, 1))]],
    ["too many entries", Array.from({ length: 33 }, (_, i) => file(`python/${i}`))],
    ["data longer than the stream", [{ name: "python/a", size: 60_000 }]],
    ["no files", [{ name: "python/", type: "5" }]],
  ];
  for (const [label, entries] of hostile) {
    it(`refuses ${label}`, async () => {
      await expect(extract(tarGz(entries))).rejects.toMatchObject({ code: "unsafe_archive" });
      expect(existsSync(join(dir, "evil"))).toBe(false);
    });
  }

  it("refuses a bomb in the tail, a damaged header and a truncated stream", async () => {
    await expect(extract(tarGz([file("python/a")], Buffer.alloc(8 * 1024 * 1024)))).rejects.toMatchObject({ code: "unsafe_archive" });
    const bad = header(file("python/a"), 0);
    bad[0] = 0x7a;
    await expect(extract(gzipSync(Buffer.concat([bad, Buffer.alloc(1024)])))).rejects.toMatchObject({ code: "unsafe_archive" });
    await expect(extract(tarGz([file("python/a", GOOD_BINARY)]).subarray(0, 60))).rejects.toMatchObject({ code: "unsafe_archive" });
  });

  it("refuses every link where links are not allowed", async () => {
    await expect(extract(tarGz([file("python/a"), link("python/l", "a")]), { symlinks: false })).rejects.toMatchObject({ code: "unsafe_archive" });
  });

  it.skipIf(process.platform === "win32")("creates links that stay inside, chains and '..' included", async () => {
    await extract(tarGz([file("python/bin/python3.14", GOOD_BINARY), link("python/bin/python3", "python3.14"), link("python/bin/python", "python3"), { name: "python/share/a/", type: "5" }, link("python/share/a/py", "../../bin/python")]));
    expect(readlinkSync(join(dir, "out", "bin", "python"))).toBe("python3");
    expect(readFileSync(join(dir, "out", "share", "a", "py")).equals(GOOD_BINARY)).toBe(true);
  });
});

const TAG = "20261215";
const assetName = (py: string, triple = "x86_64-pc-windows-msvc") => `cpython-${py}+${TAG}-${triple}-install_only_stripped.tar.gz`;
const pythonRelease = (versions: string[], tag = TAG, id = 7): FixtureRelease => ({
  id,
  tag,
  repo: "astral-sh/python-build-standalone",
  assets: versions.map((v) => {
    const name = assetName(v).replace(TAG, tag);
    return { name, archive: tarGz([file("python/python.exe", Buffer.concat([GOOD_BINARY, Buffer.from(v)]), 0o755)]), url: `https://github.com/astral-sh/python-build-standalone/releases/download/${tag}/${encodeURIComponent(name)}` };
  }),
});

const pythonEnv = () => {
  const env = setupEnv();
  const m = env.make({ definitions: [PYTHON], host: () => ({ platform: "win32", arch: "x64" }), smokeTests: { python: fixtureSmoke } });
  return { env, m };
};

describe("the Python asset", () => {
  it("installs the newest patch of the newest supported minor and replaces it when a release brings a newer one", async () => {
    const { env, m } = pythonEnv();
    env.gh.add(pythonRelease(["3.15.0", "3.13.14", "3.14.9", "3.14.11", "3.8.20"]));
    const first = await m.ensure("python");
    expect(first).toMatchObject({ version: "3.14.11", tag: TAG });
    env.gh.add(pythonRelease(["3.14.12"], "20261301", 8));
    env.clock.t += 2 * 24 * 60 * 60 * 1000;
    await m.sweepAll();
    expect((await m.status("python")).installedVersions.map((v) => v.version)).toEqual(["3.14.12"]);
    expect(existsSync(first.path)).toBe(false);
    expect(readdirSync(dirname(dirname(dirname(dirname(first.path))))).includes("3.14.11")).toBe(false);
    env.cleanup();
  });

  it("stays when the latest release moves back to one with an older CPython, or an older build of the same one", async () => {
    const { env, m } = pythonEnv();
    env.gh.add(pythonRelease(["3.14.11"]));
    const first = await m.ensure("python");
    for (const [i, version] of ["3.14.10", "3.14.11"].entries()) {
      env.gh.add(pythonRelease([version], `2026111${i}`, 5 + i));
      expect((await m.ensure("python", { userInitiated: true, force: true })).path, version).toBe(first.path);
    }
    expect((await m.status("python")).installedVersions.map((v) => [v.version, v.tag])).toEqual([["3.14.11", TAG]]);
    expect(existsSync(first.path)).toBe(true);
    env.cleanup();
  });

  it("is used only when the machine has no interpreter, downloads for a kernel but never for a look", async () => {
    const { env, m } = pythonEnv();
    env.gh.add(pythonRelease(["3.14.11"]));
    const managed = pythonResolverFromAssets(m);
    const signal = new AbortController().signal;
    expect(await managed(signal, false)).toMatchObject({ ok: false, state: "unavailable" });
    expect(env.gh.hits).toEqual([]);
    const got = await managed(signal, true);
    expect(got).toMatchObject({ ok: true, interpreter: { version: "3.14.11", source: "managed" } });
    await (got as Extract<ManagedPython, { ok: true }>).release!();
    expect(await managed(signal, false)).toMatchObject({ ok: true });

    const empty = mkdtempSync(join(tmpdir(), "cm-empty-"));
    const none = createPythonBackend({ runnerPath: "x", env: { PATH: "" }, workspaceRoots: () => [empty], managed });
    expect(await none.probe(signal)).toMatchObject({ state: "ready", source: "managed", version: "3.14.11" });
    const configured = createPythonBackend({ runnerPath: "x", env: { PATH: "" }, workspaceRoots: () => [empty], managed, configured: () => ({ path: join(empty, "python"), scope: "user" }) });
    expect(await configured.probe(signal)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("configured") });
    rmSync(empty, { recursive: true, force: true });
    env.cleanup();
  });
});
