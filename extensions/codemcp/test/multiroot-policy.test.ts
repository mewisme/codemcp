// Path policy and diagnostics across several workspace folders, on a real WorkspaceHost, real files and the REAL native
// matcher (build it first: node scripts/build-native.mjs --debug). The editor is the fake one.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG } from "../src/workspace/catalog.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { loadNative } from "../src/workspace/native.js";
import { PATH_DENIED } from "../src/workspace/pathpolicy.js";
import { topologyToken } from "../src/workspace/roots.js";
import { fakeEditor, uriOf, type FakeEditor, type OpenDocs } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string };
const nativeLoaded = loadNative(resolve(here, ".."), join(tmpdir(), "cm-mr-native-stage"), { componentVersion: pkg.version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch });
const PAIR = "0123456789abcdef".repeat(4);

let base: string;
let roots: WorkspaceRoot[] = [];
let host: WorkspaceHost;
let editor: FakeEditor;
let seq = 0;

const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);

async function exec(tool: string, args: Record<string, unknown>, layers?: unknown[]) {
  const binding = { topology: topologyToken(roots), ids: roots.map((_, i) => `r1:${i}`), names: roots.map((r) => r.name) };
  const r = await call("exec", {
    requestId: `r${++seq}`, operationId: `op-${seq}`, callerId: "agent-1", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1,
    tool, category: CATALOG[tool]!.category, args, deadlineUnixMs: Date.now() + 60_000, roots: binding,
    ...(layers === undefined ? {} : { pathPolicy: { layers } }),
  });
  return { error: r.error, structured: (r.payload["structuredContent"] ?? {}) as Record<string, unknown>, text: JSON.stringify(r.payload["content"] ?? "") };
}
const denied = (r: { error?: { message: string } | undefined }): void => expect(r.error?.message).toBe(PATH_DENIED);

/** Creates the folders (nested ones allowed) and opens them as the workspace, in this order. */
async function open(folders: [name: string, path: string][]): Promise<void> {
  roots = folders.map(([name, path], index) => {
    mkdirSync(join(base, path, "src"), { recursive: true });
    return { name, uri: uriOf(join(base, path)), scheme: "file", authority: "", index };
  });
  const docs: OpenDocs = new Map();
  editor = fakeEditor(docs);
  host = new WorkspaceHost({
    identity: { componentVersion: pkg.version, protocolVersion: PROTOCOL_VERSION },
    native: nativeLoaded,
    facts: { remoteName: null, platform: process.platform, arch: process.arch, isTrusted: () => true, workspaceFolderCount: () => roots.length, workspaceRoots: () => roots },
    files: nodeFileAccess(docs),
    editor,
    memory: () => undefined,
    home: undefined,
    now: () => Date.now(),
  });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
}

beforeAll(() => {
  expect(nativeLoaded.state.state, "build the native module first").toBe("loaded");
});
beforeEach(() => {
  if (base) rmSync(base, { recursive: true, force: true });
  base = mkdtempSync(join(tmpdir(), "cm-mr-"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("per-folder path policy", () => {
  it("writes one folder, only reads the next and denies an unlisted one, for the same relative path", async () => {
    await open([["a", "a"], ["b", "b"], ["c", "c"]]);
    for (const f of ["a", "b", "c"]) writeFileSync(join(base, f, "src", "f.ts"), `export const ${f} = 1;\n`);
    const layers = [{ roots: { "r1:0": {}, b: { write: [] } } }];
    const write = (root: number) => exec("write_file", { root, path: "src/f.ts", content: "changed\n", overwrite: true }, layers);
    const read = (root: number) => exec("read_file", { root, path: "src/f.ts" }, layers);
    expect((await write(0)).error).toBeUndefined();
    denied(await write(1));
    denied(await write(2));
    expect((await read(1)).text).toContain("const b");
    denied(await read(2));
    expect(["a", "b", "c"].map((f) => readFileSync(join(base, f, "src", "f.ts"), "utf8"))).toEqual(["changed\n", "export const b = 1;\n", "export const c = 1;\n"]);
  });

  it("applies every containing folder's rules to a file of nested folders, whichever folder is named", async () => {
    await open([["outer", "o"], ["inner", "o/in"]]);
    writeFileSync(join(base, "o", "in", "src", "f.ts"), "inner\n");
    writeFileSync(join(base, "o", "src", "f.ts"), "outer\n");
    const layers = [{ roots: { outer: {}, inner: { read: [] } } }];
    denied(await exec("read_file", { root: 0, path: "in/src/f.ts" }, layers));
    denied(await exec("read_file", { root: 1, path: "src/f.ts" }, layers));
    expect((await exec("read_file", { root: 0, path: "src/f.ts" }, layers)).error).toBeUndefined();
    // the outer folder's deny reaches the file through the inner folder too
    denied(await exec("read_file", { root: 1, path: "src/f.ts" }, [{ roots: { outer: { deny: ["in/src"] }, inner: {} } }]));
    const listed = await exec("list_files", { root: 0 }, layers);
    expect(listed.structured["files"]).toEqual(["src/f.ts"]);
  });

  it("applies the outer folder's rules to a folder that is a link into it", async () => {
    mkdirSync(join(base, "o", "in"), { recursive: true });
    symlinkSync(join(base, "o", "in"), join(base, "alias"), "junction");
    await open([["outer", "o"], ["inner", "alias"]]);
    writeFileSync(join(base, "o", "in", "src", "f.ts"), "SECRET\n");
    writeFileSync(join(base, "o", "in", "src", "ok.ts"), "fine\n");
    const layers = [{ roots: { outer: { deny: ["in/src/f.ts"] }, inner: {} } }];
    denied(await exec("read_file", { root: 1, path: "src/f.ts" }, layers));
    denied(await exec("write_file", { root: 1, path: "src/f.ts", content: "x", overwrite: true }, layers));
    expect((await exec("read_file", { root: 1, path: "src/ok.ts" }, layers)).error).toBeUndefined();
    expect((await exec("list_files", { root: 1 }, layers)).structured["files"]).toEqual(["src/ok.ts"]);
    editor.diagnosticsList = ["f", "ok"].map((n) => ({ uri: uriOf(join(base, "alias", "src", `${n}.ts`)), line: 1, column: 1, endLine: 1, endColumn: 2, severity: "error" as const, message: n }));
    expect((await exec("get_diagnostics", {}, layers)).structured["diagnostics"]).toMatchObject([{ path: "src/ok.ts" }]);
    // and the other way round: a rule of the linked folder holds when the file is named through the outer one
    denied(await exec("read_file", { root: 0, path: "in/src/f.ts" }, [{ roots: { outer: {}, inner: { deny: ["src/f.ts"] } } }]));
  });

  it("denies folders that share a name unless their id is listed", async () => {
    await open([["lib", "x/lib"], ["lib", "y/lib"]]);
    for (const f of ["x", "y"]) writeFileSync(join(base, f, "lib", "src", "f.ts"), "t\n");
    for (const root of [0, 1]) denied(await exec("read_file", { root, path: "src/f.ts" }, [{ roots: { lib: {} } }]));
    const byId = [{ roots: { "r1:1": {} } }];
    denied(await exec("read_file", { root: 0, path: "src/f.ts" }, byId));
    expect((await exec("read_file", { root: 1, path: "src/f.ts" }, byId)).error).toBeUndefined();
  });

  it("keeps a parent's and a child's folder rules together", async () => {
    await open([["a", "a"], ["b", "b"]]);
    for (const f of ["a", "b"]) writeFileSync(join(base, f, "src", "f.ts"), "t\n");
    const layers = [{ roots: { a: {}, b: {} } }, { roots: { b: {} } }];
    denied(await exec("read_file", { root: 0, path: "src/f.ts" }, layers));
    expect((await exec("read_file", { root: 1, path: "src/f.ts" }, layers)).error).toBeUndefined();
  });
});

describe("folder-relative results", () => {
  const diagnostic = (file: string, message: string) => ({ uri: uriOf(join(base, file)), line: 1, column: 1, endLine: 1, endColumn: 2, severity: "error" as const, message });
  const shown = (r: { structured: Record<string, unknown> }) => (r.structured["diagnostics"] as { root: number; path: string; message: string }[]).map((d) => [d.root, d.path, d.message]);

  it("filters diagnostics to a named folder and reports them relative to it, and keeps all folders without one", async () => {
    await open([["outer", "o"], ["inner", "o/in"], ["other", "p"]]);
    editor.diagnosticsList = [diagnostic("o/src/a.ts", "a"), diagnostic("o/in/src/b.ts", "b"), diagnostic("p/src/c.ts", "c")];
    expect(shown(await exec("get_diagnostics", {}))).toEqual([[0, "src/a.ts", "a"], [1, "src/b.ts", "b"], [2, "src/c.ts", "c"]]);
    expect(shown(await exec("get_diagnostics", { root: 0 }))).toEqual([[0, "src/a.ts", "a"], [0, "in/src/b.ts", "b"]]);
    expect(shown(await exec("get_diagnostics", { root: 1 }))).toEqual([[1, "src/b.ts", "b"]]);
    expect(shown(await exec("get_diagnostics", { root: 0, path: "in/src/b.ts" }))).toEqual([[0, "in/src/b.ts", "b"]]);
  });

  it("describes a rename relative to the named folder, else to the most specific one", async () => {
    await open([["outer", "o"], ["inner", "o/in"]]);
    writeFileSync(join(base, "o", "in", "src", "f.ts"), "old\n");
    editor.rename = { files: [{ uri: uriOf(join(base, "o", "in", "src", "f.ts")), edits: [{ start: 0, end: 3, newText: "new" }] }] };
    const rename = async (args: Record<string, unknown>) => { const r = await exec("lsp_rename", { line: 1, column: 1, newName: "new", ...args }); expect(r.error).toBeUndefined(); return r.structured["files"]; };
    expect(await rename({ root: 0, path: "in/src/f.ts" })).toMatchObject([{ root: 0, path: "in/src/f.ts" }]);
    expect(await rename({ path: "in/src/f.ts" })).toMatchObject([{ root: 1, path: "src/f.ts" }]);
  });
});
