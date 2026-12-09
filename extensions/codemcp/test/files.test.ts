// Real files in temp directories (including symlinks/junctions); the only substitution is a map standing in for the
// editor's open-document state.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkspaceRoot } from "@codemcp/protocol";
import { readFile } from "../src/workspace/files.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { splitRelative } from "../src/workspace/fsguard.js";

let base: string;
let rootA: string;
let rootB: string;
let outside: string;
let roots: WorkspaceRoot[];
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
const files = nodeFileAccess(open);
const uriOf = (p: string) => pathToFileURL(p).toString();

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-files-"));
  rootA = join(base, "a");
  rootB = join(base, "b");
  outside = join(base, "outside");
  for (const d of [rootA, rootB, outside, join(rootA, "src")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(rootA, "src", "main.txt"), "hello\nwörld ✓\n");
  writeFileSync(join(rootA, "bin.dat"), Buffer.from([1, 2, 0, 3]));
  writeFileSync(join(rootB, "other.txt"), "from b");
  writeFileSync(join(outside, "secret.txt"), "TOP SECRET");
  writeFileSync(join(rootA, "big.txt"), "x".repeat(5000));
  roots = [rootA, rootB].map((p, i) => ({ name: `r${i}`, uri: uriOf(p), scheme: "file", authority: "", index: i }));
  try {
    // 'junction' works for directories on Windows without elevation; on POSIX it is a normal symlink.
    symlinkSync(outside, join(rootA, "escape-dir"), "junction");
    symlinkSync(join(outside, "secret.txt"), join(rootA, "escape-file.txt"), "file");
  } catch {
    /* symlink creation not permitted here: the escape tests below are skipped via `linked` */
  }
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const rejects = (p: Promise<unknown>, msg: RegExp) => expect(p).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringMatching(msg) });

describe("read_file", () => {
  it("reads from disk and reports provenance", async () => {
    const r = await readFile(files, roots, { path: "src/main.txt" });
    expect(r.content[0]).toEqual({ type: "text", text: "hello\nwörld ✓\n" });
    expect(r.structuredContent).toMatchObject({ source: "disk", dirty: false, root: 0, path: "src/main.txt", containment: "canonical", truncated: false });
    expect(String(r.structuredContent["uri"])).toMatch(/^file:\/\/\//);
  });

  it("returns unsaved editor changes instead of the stale bytes on disk", async () => {
    const uri = `${uriOf(rootA)}/src/main.txt`;
    open.set(uri, { text: "DIRTY EDIT", dirty: true, version: 7 });
    const r = await readFile(files, roots, { path: "src/main.txt" });
    expect(r.content[0]).toEqual({ type: "text", text: "DIRTY EDIT" });
    expect(r.structuredContent).toMatchObject({ source: "editorBuffer", dirty: true });
    open.delete(uri);
    expect((await readFile(files, roots, { path: "src/main.txt" })).structuredContent["source"]).toBe("disk");
  });

  it("addresses the right root in multi-root workspaces and rejects unknown roots", async () => {
    expect((await readFile(files, roots, { path: "other.txt", root: 1 })).content[0]).toEqual({ type: "text", text: "from b" });
    await rejects(readFile(files, roots, { path: "other.txt", root: 0 }), /not found/);
    await rejects(readFile(files, roots, { path: "other.txt", root: 5 }), /no workspace root/);
  });

  it("windows the file with offset/maxBytes without splitting UTF-8 characters", async () => {
    const full = "hello\nwörld ✓\n";
    const bytes = Buffer.from(full);
    // cut inside the two-byte 'ö' (offset 7 is its continuation byte) and inside the three-byte '✓'
    const a = await readFile(files, roots, { path: "src/main.txt", offset: 7, maxBytes: 5 });
    const text = String(a.content[0]?.["text"]);
    expect(text).not.toContain("\uFFFD");
    expect(full).toContain(text);
    expect(a.structuredContent["truncated"]).toBe(true);
    expect(a.structuredContent["sizeBytes"]).toBe(bytes.byteLength);
    const b = await readFile(files, roots, { path: "big.txt", maxBytes: 100 });
    expect(String(b.content[0]?.["text"])).toHaveLength(100);
    expect(b.structuredContent).toMatchObject({ truncated: true, returnedBytes: 100 });
  });

  it("refuses binaries, directories and missing files without leaking paths", async () => {
    await rejects(readFile(files, roots, { path: "bin.dat" }), /binary/);
    await rejects(readFile(files, roots, { path: "src" }), /not a regular file/);
    const e = await readFile(files, roots, { path: "nope/missing.txt" }).catch((x: Error) => x);
    expect(e).toMatchObject({ message: "file not found" });
    expect(String((e as Error).message)).not.toContain(base);
  });

  it("denies traversal, absolute paths, URIs, encoded separators and Windows aliasing", async () => {
    for (const p of ["../outside/secret.txt", "src/../../outside/secret.txt", "/etc/passwd", "C:/Windows/win.ini", "c:secret", "file:///etc/passwd", "src\\main.txt", "%2e%2e/outside/secret.txt", "src/%2e%2e/%2e%2e/outside/secret.txt", "src%2fmain.txt%00", "..%5coutside", "a//b", "./src/main.txt", "con.txt", "nul", "src/main.txt.", "src/main.txt ", "a:b", "~/x", "x\u0000y", "x\ny"]) {
      await expect(readFile(files, roots, { path: p }), p).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    expect(() => splitRelative("%252e%252e/x")).toThrow(); // double-encoded traversal
  });

  it("denies symlinks and junctions that leave the workspace root", async () => {
    let linked = true;
    try { await readFile(files, roots, { path: "escape-file.txt" }); linked = false; } catch (e) {
      expect(e).toMatchObject({ message: expect.stringMatching(/outside the workspace root/) });
    }
    expect(linked).toBe(true);
    await rejects(readFile(files, roots, { path: "escape-dir/secret.txt" }), /outside the workspace root/);
  });

  it("is case-sensitive only where the filesystem is", async () => {
    const attempt = readFile(files, roots, { path: "SRC/MAIN.TXT" });
    if (files.caseInsensitive) expect((await attempt).content[0]).toBeDefined();
    else await rejects(attempt, /not found/);
  });
});

describe("read_file revisions and line ranges", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const sc = (r: Awaited<ReturnType<typeof readFile>>) => r.structuredContent;

  it("identifies the exact text read, from disk and from a dirty buffer, and counts lines", async () => {
    const disk = sc(await readFile(files, roots, { path: "src/main.txt" }));
    expect(disk["revision"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(disk["lineCount"]).toBe(2);
    const uri = `${uriOf(rootA)}/src/main.txt`;
    open.set(uri, { text: "DIRTY EDIT", dirty: true, version: 3 });
    const dirty = sc(await readFile(files, roots, { path: "src/main.txt" }));
    open.delete(uri);
    expect(dirty["revision"]).not.toBe(disk["revision"]);
    expect(dirty["lineCount"]).toBe(1);
    expect(sc(await readFile(files, roots, { path: "src/main.txt", offset: 3, maxBytes: 4 }))["revision"]).toBe(disk["revision"]);
  });

  it("returns whole lines for a range and continues with nextStartLine when the budget stops it", async () => {
    writeFileSync(join(rootA, "lines.txt"), lines(100));
    const exact = await readFile(files, roots, { path: "lines.txt", startLine: 3, endLine: 5 });
    expect(exact.content[0]).toEqual({ type: "text", text: "line 3\nline 4\nline 5\n" });
    expect(sc(exact)).toMatchObject({ startLine: 3, endLine: 5, truncated: false, lineCount: 100 });
    expect(sc(exact)["nextStartLine"]).toBeUndefined();

    const first = await readFile(files, roots, { path: "lines.txt", startLine: 1, maxBytes: 30 });
    const text = String(first.content[0]?.["text"]);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n").filter(Boolean).every((l) => /^line \d+$/.test(l))).toBe(true);
    expect(sc(first)["truncated"]).toBe(true);
    const next = await readFile(files, roots, { path: "lines.txt", startLine: sc(first)["nextStartLine"] as number, endLine: 100 });
    expect(String(next.content[0]?.["text"]).startsWith(`line ${sc(first)["nextStartLine"]}\n`)).toBe(true);
    expect(sc(first)["revision"]).toBe(sc(next)["revision"]);
  });

  it("handles a final line without a newline, CRLF files and empty files", async () => {
    writeFileSync(join(rootA, "tail.txt"), "a\r\nb\r\nlast");
    const r = await readFile(files, roots, { path: "tail.txt", startLine: 2 });
    expect(r.content[0]).toEqual({ type: "text", text: "b\r\nlast" });
    expect(sc(r)).toMatchObject({ startLine: 2, endLine: 3, lineCount: 3, truncated: false });
    writeFileSync(join(rootA, "empty.txt"), "");
    expect(sc(await readFile(files, roots, { path: "empty.txt", startLine: 1 }))).toMatchObject({ lineCount: 0, returnedBytes: 0, endLine: 0 });
  });

  it("cuts a single over-long line on a character boundary and says so", async () => {
    writeFileSync(join(rootA, "wide.txt"), "é".repeat(100) + "\nnext\n");
    const r = await readFile(files, roots, { path: "wide.txt", startLine: 1, maxBytes: 51 });
    expect(sc(r)).toMatchObject({ truncated: true, lineTruncated: true });
    expect(String(r.content[0]?.["text"])).toMatch(/^é+$/);
    expect(sc(r)["returnedBytes"]).toBe(50);
  });

  it("rejects a start past the end, an inverted range, and mixing offset with lines", async () => {
    await rejects(readFile(files, roots, { path: "lines.txt", startLine: 101 }), /past the last line/);
    await rejects(readFile(files, roots, { path: "lines.txt", startLine: 9, endLine: 3 }), /before startLine/);
    await rejects(readFile(files, roots, { path: "lines.txt", startLine: 1, offset: 4 }), /either offset or a line range/);
  });
});
