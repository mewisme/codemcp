// Real files in temp directories (including symlinks/junctions); the only substitution is a map standing in for the
// editor's open-document state.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkspaceRoot } from "@codemcp/protocol";
import { readFile } from "../src/files.js";
import { nodeFileAccess } from "../src/files-node.js";
import { splitRelative } from "../src/fsguard.js";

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
