// Per-agent path policy enforced by a real WorkspaceHost on real files, with the REAL native matcher (build it first:
// node scripts/build-native.mjs --debug). The editor is the fake one that works on the same files.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { CATALOG, gatewayLocalPathClasses, pathClassTable } from "../src/workspace/catalog.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { loadNative } from "../src/workspace/native.js";
import { PATH_DENIED } from "../src/workspace/pathpolicy.js";
import { fakeEditor, uriOf, type FakeEditor, type OpenDocs } from "./support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string };
const nativeLoaded = loadNative(resolve(here, ".."), join(tmpdir(), "cm-pp-native-stage"), { componentVersion: pkg.version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch });
const PAIR = "0123456789abcdef".repeat(4);
const folds = process.platform === "win32" || process.platform === "darwin";

let base: string;
let ws: string;
let outside: string;
let roots: WorkspaceRoot[] = [];
let linksOk = false;
let host: WorkspaceHost;
let editor: FakeEditor;
let seq = 0;

const POLICY = { layers: [{ read: ["src/**/*.ts"], write: ["src/**/*.ts"] }] };
const read = (p: string): string => readFileSync(join(ws, p), "utf8");
const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);

/** Runs one tool call through the host the way the gateway sends it, with or without a path policy. */
async function exec(tool: string, args: Record<string, unknown>, pathPolicy: unknown = POLICY /* null: no policy */, caller = "agent-1") {
  const entry = CATALOG[tool];
  const r = await call("exec", { requestId: `r${++seq}`, operationId: `op-${seq}`, callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool, category: entry?.category ?? "read", args, deadlineUnixMs: Date.now() + 60_000, ...(pathPolicy === null ? {} : { pathPolicy }) });
  return { error: r.error, structured: (r.payload["structuredContent"] ?? {}) as Record<string, unknown>, text: JSON.stringify(r.payload["content"] ?? "") };
}
const denied = (r: { error?: { code: string; message: string } | undefined }): void => {
  expect(r.error).toMatchObject({ code: "InvalidRequest", message: PATH_DENIED });
};

beforeAll(() => {
  expect(nativeLoaded.state.state, "build the native module first").toBe("loaded");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeEach(async () => {
  if (base) rmSync(base, { recursive: true, force: true });
  base = mkdtempSync(join(tmpdir(), "cm-pp-"));
  ws = join(base, "ws");
  outside = join(base, "outside");
  for (const d of [ws, outside, join(ws, "src", "sub"), join(ws, "docs"), join(ws, "secret")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ws, "src", "a.ts"), "export const marker = 1;\n");
  writeFileSync(join(ws, "src", "b.ts"), "export const other = marker;\n");
  writeFileSync(join(ws, "src", "private.ts"), "export const hidden = 'PRIVATE';\n");
  writeFileSync(join(ws, "src", "sub", "c.ts"), "export const nested = 3;\n");
  writeFileSync(join(ws, "docs", "a.md"), "# docs TOPSECRETVALUE\n");
  writeFileSync(join(ws, "README.md"), "readme TOPSECRETVALUE\n");
  writeFileSync(join(ws, "secret", "s.txt"), "TOPSECRETVALUE\n");
  writeFileSync(join(outside, "x.ts"), "export const escaped = 'OUTSIDEVALUE';\n");
  linksOk = true;
  try {
    symlinkSync(join(outside, "x.ts"), join(ws, "src", "link-out.ts"), "file");
    symlinkSync(join(ws, "docs", "a.md"), join(ws, "src", "link-docs.ts"), "file");
  } catch {
    linksOk = false; // creating links needs a privilege on some Windows setups
  }
  roots = [{ name: "ws", uri: uriOf(ws), scheme: "file", authority: "", index: 0 }];
  const open: OpenDocs = new Map();
  editor = fakeEditor(open);
  host = new WorkspaceHost({
    identity: { componentVersion: pkg.version, protocolVersion: PROTOCOL_VERSION },
    native: nativeLoaded,
    facts: { remoteName: null, platform: process.platform, arch: process.arch, isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => roots },
    files: nodeFileAccess(open),
    editor,
    memory: () => undefined,
    home: undefined,
    now: () => Date.now(),
  });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
});

describe("single file reads and writes", () => {
  it("writes inside the policy, refuses outside it and leaves the file alone", async () => {
    expect((await exec("write_file", { path: "src/new.ts", content: "export {};\n" })).error).toBeUndefined();
    expect(read("src/new.ts")).toBe("export {};\n");
    expect((await exec("write_file", { path: "src/a.ts", content: "changed\n", overwrite: true })).error).toBeUndefined();
    const out = await exec("write_file", { path: "docs/a.md", content: "owned\n", overwrite: true });
    denied(out);
    expect(read("docs/a.md")).toContain("TOPSECRETVALUE");
    denied(await exec("write_file", { path: "docs/new.md", content: "x" }));
    expect(existsSync(join(ws, "docs", "new.md"))).toBe(false);
  });

  it("reads inside, refuses outside with an error that names neither the policy nor a path", async () => {
    expect((await exec("read_file", { path: "src/a.ts" })).text).toContain("marker");
    const r = await exec("read_file", { path: "README.md" });
    denied(r);
    expect(JSON.stringify(r)).not.toMatch(/README|src\/\*\*|\.ts|cm-pp/);
  });

  it("a write-only path is not readable and a read-only path is not writable", async () => {
    const p = { layers: [{ read: ["src/**/*.ts"], write: ["docs/**"] }] };
    denied(await exec("read_file", { path: "docs/a.md" }, p));
    denied(await exec("write_file", { path: "src/a.ts", content: "x", overwrite: true }, p));
    expect(read("src/a.ts")).toContain("marker");
    expect((await exec("write_file", { path: "docs/a.md", content: "ok\n", overwrite: true }, p)).error).toBeUndefined();
  });

  it("refuses .. and absolute paths", async () => {
    for (const path of ["src/../README.md", "../outside/x.ts", join(ws, "README.md"), "/etc/passwd", "C:/Windows/win.ini"]) {
      const r = await exec("read_file", { path });
      expect(r.error?.code, path).toBe("InvalidRequest");
      expect(r.text, path).not.toContain("TOPSECRETVALUE");
    }
  });

  it("deny beats allow", async () => {
    const p = { layers: [{ read: ["src/**"], write: ["src/**"], deny: ["src/private.ts"] }] };
    expect((await exec("read_file", { path: "src/a.ts" }, p)).error).toBeUndefined();
    denied(await exec("read_file", { path: "src/private.ts" }, p));
    denied(await exec("write_file", { path: "src/private.ts", content: "x", overwrite: true }, p));
  });

  it.skipIf(!folds)("a differently cased spelling is the same file, also for deny", async () => {
    expect((await exec("read_file", { path: "SRC/A.TS" })).text).toContain("marker");
    const p = { layers: [{ read: ["src/**"], deny: ["src/private.ts"] }] };
    denied(await exec("read_file", { path: "SRC/PRIVATE.TS" }, p));
    denied(await exec("read_file", { path: "README.MD" }));
  });

  it("a glob wider than the policy gets only the policy", async () => {
    const r = await exec("list_files", { pattern: "**/*" });
    const files = r.structured["files"] as string[];
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((f) => /^src\/.*\.ts$/.test(f))).toBe(true);
  });
});

describe("symlinks", () => {
  it("a link inside the pattern to a file outside the workspace is refused, for reads and writes", async (t) => {
    if (!linksOk) t.skip();
    const r = await exec("read_file", { path: "src/link-out.ts" });
    denied(r);
    expect(r.text).not.toContain("OUTSIDEVALUE");
    denied(await exec("write_file", { path: "src/link-out.ts", content: "pwned\n", overwrite: true }));
    expect(readFileSync(join(outside, "x.ts"), "utf8")).toContain("OUTSIDEVALUE");
  });

  it("a link inside the pattern to a file the policy does not allow is refused", async (t) => {
    if (!linksOk) t.skip();
    denied(await exec("read_file", { path: "src/link-docs.ts" }));
    denied(await exec("write_file", { path: "src/link-docs.ts", content: "pwned\n", overwrite: true }));
    expect(read("docs/a.md")).toContain("TOPSECRETVALUE");
  });

  it("search never returns what a link leads to", async (t) => {
    if (!linksOk) t.skip();
    const r = await exec("search_text", { query: "OUTSIDEVALUE" });
    expect(r.structured["matches"]).toEqual([]);
    expect((await exec("search_text", { query: "TOPSECRETVALUE" })).text).not.toContain("TOPSECRETVALUE");
  });
});

describe("enumerating tools", () => {
  it("search_text without a path never returns content from files outside the read policy", async () => {
    for (const regex of [false, true]) {
      const r = await exec("search_text", { query: "TOPSECRETVALUE", regex });
      expect(r.structured["matches"], `regex ${regex}`).toEqual([]);
      expect(r.text).not.toContain("TOPSECRETVALUE");
    }
    const hit = await exec("search_text", { query: "marker" });
    expect((hit.structured["matches"] as { path: string }[]).map((m) => m.path).sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("a search under a policy knows of files beyond the first long listing", async () => {
    const real = editor.findFiles;
    // the readable file comes after more entries than one listing fetches
    editor.findFiles = async (_root, _glob, max) => [...Array.from({ length: 12_000 }, (_, i) => `docs/${i}.md`), "src/a.ts", "src/b.ts"].slice(0, max);
    try {
      expect((await exec("list_files", { maxResults: 1 })).structured).toMatchObject({ files: ["src/a.ts"], truncated: true });
      expect((await exec("search_text", { query: "marker" })).structured).toMatchObject({ scannedFiles: 2, filesTruncated: false });
    } finally {
      editor.findFiles = real;
    }
  });

  it("list_files omits outside entries", async () => {
    const r = await exec("list_files", {});
    expect((r.structured["files"] as string[]).sort()).toEqual(["src/a.ts", "src/b.ts", "src/private.ts", "src/sub/c.ts"]);
    expect(r.text).not.toMatch(/README|docs|secret/);
  });

  it("diagnostics, symbols and references outside the read policy are dropped", async () => {
    const loc = (p: string) => ({ uri: uriOf(join(ws, p)), line: 1, column: 1 });
    editor.diagnosticsList = [{ ...loc("src/a.ts"), severity: "error", message: "in" }, { ...loc("README.md"), severity: "error", message: "OUTSIDE" }];
    const d = await exec("get_diagnostics", {});
    expect((d.structured["diagnostics"] as { path: string }[]).map((x) => x.path)).toEqual(["src/a.ts"]);
    editor.diagnosticsList = [{ ...loc("src/a.ts"), severity: "error", message: "in", related: [{ ...loc("README.md"), message: "OUTSIDE" }] }];
    expect((await exec("get_diagnostics", {})).text).not.toMatch(/README|OUTSIDE/);
    editor.symbolList = [{ ...loc("src/a.ts"), name: "marker", kind: "const" }, { ...loc("docs/a.md"), name: "marker", kind: "const" }];
    const s = await exec("find_symbols", { query: "marker" });
    expect((s.structured["symbols"] as { path: string }[]).map((x) => x.path)).toEqual(["src/a.ts"]);
    editor.refs = [loc("src/b.ts"), loc("README.md")];
    const refs = await exec("find_references", { path: "src/a.ts", line: 1, column: 14 });
    expect((refs.structured["locations"] as { path: string }[]).map((x) => x.path)).toEqual(["src/b.ts"]);
    denied(await exec("find_references", { path: "README.md", line: 1, column: 1 }));
    denied(await exec("hover", { path: "docs/a.md", line: 1, column: 1 }));
  });
});

describe("multi-target operations are all or nothing", () => {
  it("rename_path needs write on both ends", async () => {
    denied(await exec("rename_path", { from: "src/a.ts", to: "docs/a2.md" }));
    denied(await exec("rename_path", { from: "docs/a.md", to: "src/moved.ts" }));
    expect(existsSync(join(ws, "src", "a.ts"))).toBe(true);
    expect(existsSync(join(ws, "docs", "a2.md"))).toBe(false);
    expect(existsSync(join(ws, "docs", "a.md"))).toBe(true);
    expect((await exec("rename_path", { from: "src/a.ts", to: "src/z.ts" })).error).toBeUndefined();
    expect(existsSync(join(ws, "src", "z.ts"))).toBe(true);
  });

  it("a directory is moved or deleted only when everything below it may be", async () => {
    const p = { layers: [{ read: ["src/**"], write: ["src/**"], deny: ["src/sub/keep.ts"] }] };
    writeFileSync(join(ws, "src", "sub", "keep.ts"), "keep\n");
    denied(await exec("delete_path", { path: "src/sub", recursive: true }, p));
    denied(await exec("rename_path", { from: "src/sub", to: "src/moved" }, p));
    expect(existsSync(join(ws, "src", "sub", "c.ts"))).toBe(true);
    expect(existsSync(join(ws, "src", "sub", "keep.ts"))).toBe(true);
    denied(await exec("delete_path", { path: "docs", recursive: true }));
    expect(existsSync(join(ws, "docs", "a.md"))).toBe(true);
  });

  it("lsp_rename touching a file outside refuses the whole edit and changes nothing", async () => {
    const a = uriOf(join(ws, "src", "a.ts"));
    const d = uriOf(join(ws, "docs", "a.md"));
    editor.rename = { files: [{ uri: a, edits: [{ start: 13, end: 19, newText: "renamed" }] }, { uri: d, edits: [{ start: 7, end: 20, newText: "REPLACED" }] }] };
    const before = [read("src/a.ts"), read("docs/a.md")];
    denied(await exec("lsp_rename", { path: "src/a.ts", line: 1, column: 14, newName: "renamed" }));
    expect([read("src/a.ts"), read("docs/a.md")]).toEqual(before);
  });

  it("edit_apply of a proposal that touches an outside file is refused whole, before any file changes", async () => {
    const a = uriOf(join(ws, "src", "a.ts"));
    const d = uriOf(join(ws, "docs", "a.md"));
    editor.rename = { files: [{ uri: a, edits: [{ start: 13, end: 19, newText: "renamed" }] }, { uri: d, edits: [{ start: 7, end: 20, newText: "REPLACED" }] }] };
    // an unrestricted call creates the proposal; the same principal then applies it under a policy
    const made = await exec("lsp_rename", { path: "src/a.ts", line: 1, column: 14, newName: "renamed" }, null);
    expect(made.error).toBeUndefined();
    const id = made.structured["proposalId"] as string;
    const before = [read("src/a.ts"), read("docs/a.md")];
    denied(await exec("edit_apply", { proposalId: id }));
    expect([read("src/a.ts"), read("docs/a.md")]).toEqual(before);
    // nothing was lost: without the policy the same proposal applies
    expect((await exec("edit_apply", { proposalId: id }, null)).error).toBeUndefined();
    expect(read("src/a.ts")).toContain("renamed");
    expect(read("docs/a.md")).toContain("REPLACED");
  });
});

describe("tool classes", () => {
  it("refuses an unconfinable tool before it runs", async () => {
    const r = await exec("run_command", { command: `node -e "require('fs').writeFileSync('ran.txt','x')"` });
    expect(r.error?.code).toBe("UnsupportedCapability");
    expect(existsSync(join(ws, "ran.txt"))).toBe(false);
    for (const tool of ["execute", "process_start", "test_run", "debug_launch", "git_show", "skill_read", "project_context", "review_diff", "resource_read", "problem_trace"]) {
      expect((await exec(tool, {})).error?.code, tool).toBe("UnsupportedCapability");
    }
  });

  it("refuses a tool that has no class, and only under a policy", async () => {
    CATALOG["pp_unclassified"] = { category: "read", run: async () => ({ content: [{ type: "text", text: "ran" }], structuredContent: {} }) };
    try {
      expect((await exec("pp_unclassified", {})).error?.code).toBe("UnsupportedCapability");
      expect((await exec("pp_unclassified", {}, null)).error).toBeUndefined();
    } finally {
      delete CATALOG["pp_unclassified"];
    }
  });

  it("every catalogue tool has a class and the exported table lists exactly the catalogue", () => {
    const missing = Object.entries(CATALOG).filter(([, e]) => e.pathClass === undefined).map(([n]) => n);
    expect(missing).toEqual([]);
    const table = pathClassTable();
    expect(table.map(([n]) => n)).toEqual(Object.keys(CATALOG));
    expect(table.every(([, c]) => c === "aware" || c === "pure" || c === "unconfinable")).toBe(true);
    const local = gatewayLocalPathClasses().map(([n]) => n);
    expect(local.filter((n) => n in CATALOG)).toEqual([]);
    expect(table.find(([n]) => n === "run_command")?.[1]).toBe("unconfinable");
    expect(table.find(([n]) => n === "write_file")?.[1]).toBe("aware");
  });

  it("pure tools run under a policy", async () => {
    expect((await exec("resource_list", {})).error).toBeUndefined();
    expect((await exec("workspace_info", {})).error).toBeUndefined();
  });
});

describe("without a policy nothing changes", () => {
  it("reads, writes and searches everywhere", async () => {
    expect((await exec("read_file", { path: "README.md" }, null)).text).toContain("TOPSECRETVALUE");
    expect((await exec("write_file", { path: "docs/a.md", content: "ok\n", overwrite: true }, null)).error).toBeUndefined();
    expect((await exec("search_text", { query: "TOPSECRETVALUE" }, null)).structured["matches"]).not.toEqual([]);
    expect((await exec("list_files", {}, null)).structured["files"] as string[]).toContain("README.md");
  });

  it("an empty list of layers restricts no path (tool classes still apply)", async () => {
    expect((await exec("read_file", { path: "README.md" }, { layers: [] })).text).toContain("TOPSECRETVALUE");
  });
});

describe("envelope validation", () => {
  it("a malformed or oversized policy is refused before anything runs", async () => {
    for (const bad of [{ layers: [{ read: "src/**" }] }, { layers: [{ read: ["a/../b"] }] }, { layers: Array.from({ length: 9 }, () => ({})) }, { layers: [], extra: 1 }]) {
      const r = await exec("write_file", { path: "src/x.ts", content: "x" }, bad);
      expect(r.error?.code, JSON.stringify(bad)).toBe("InvalidRequest");
      expect(existsSync(join(ws, "src", "x.ts"))).toBe(false);
    }
  });
});

const gitOk = spawnSync("git", ["--version"]).status === 0;
describe.skipIf(!gitOk)("git tools", () => {
  const g = (...a: string[]): string => execFileSync("git", a, { cwd: ws, encoding: "utf8" });
  beforeEach(() => {
    g("init", "-q");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "t");
    g("add", "-A");
    g("commit", "-q", "-m", "init");
    writeFileSync(join(ws, "src", "a.ts"), "export const marker = 2;\n");
    writeFileSync(join(ws, "README.md"), "readme NEWSECRET\n");
    writeFileSync(join(ws, "secret", "extra.txt"), "UNTRACKEDSECRET\n");
  });

  it("git_status lists only readable paths", async () => {
    const r = await exec("git_status", {});
    expect(r.error).toBeUndefined();
    const paths = (r.structured["entries"] as { path: string }[]).map((e) => e.path);
    expect(paths).toEqual(["src/a.ts"]);
    expect((await exec("git_status", {}, null)).structured["entries"] as unknown[]).toHaveLength(3);
  });

  it("git_diff shows only readable files, also when asked for others by name", async () => {
    const all = await exec("git_diff", {});
    expect(all.text).toContain("marker = 2");
    expect(all.text).not.toContain("NEWSECRET");
    const asked = await exec("git_diff", { paths: ["README.md"] });
    expect(asked.error).toBeUndefined();
    expect(asked.text).not.toContain("NEWSECRET");
    expect(asked.text).toContain("no changes");
  });

  it("git_log refuses a path it may not read", async () => {
    expect((await exec("git_log", {})).error).toBeUndefined();
    expect((await exec("git_log", { path: "src/a.ts" })).error).toBeUndefined();
    denied(await exec("git_log", { path: "README.md" }));
  });
});

describe("changes_list", () => {
  it("shows only files the agent may read", async () => {
    await exec("write_file", { path: "src/n.ts", content: "x\n" }, null);
    await exec("write_file", { path: "docs/n.md", content: "x\n" }, null);
    const own = await exec("changes_list", {}, null);
    expect(JSON.stringify(own.structured)).toContain("docs/n.md");
    const r = await exec("changes_list", {});
    expect(JSON.stringify(r.structured)).toContain("src/n.ts");
    expect(JSON.stringify(r.structured)).not.toContain("docs/n.md");
  });
});
