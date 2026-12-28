// CAS edits of mcp.json and the read-only import preview.
import { mkdirSync, mkdtempSync, promises as fsp, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { atomicWrite } from "../src/workspace/capabilities/atomic.js";
import { applyServerEdit, editMcpText, readMcpFile, type EditTarget } from "../src/workspace/capabilities/edit.js";
import { previewImport } from "../src/workspace/capabilities/import.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "cm-edit-"));
  dirs.push(d);
  return d;
}
const server = { transport: "stdio", command: "npx", args: ["tool@1.0.0"] };

describe("applyServerEdit", () => {
  it("creates, keeps unrelated entries and formatting, and conflicts on a stale revision", async () => {
    const target: EditTarget = { scope: "projectLocal", base: temp() };
    const created = await applyServerEdit(target, { kind: "upsert", id: "one", server }, null);
    expect(JSON.parse(created.text!)).toEqual({ schemaVersion: 1, servers: { one: server } });

    const path = created.path;
    writeFileSync(path, "{\r\n\t\"schemaVersion\": 1,\r\n\t\"note\": \"mine\",\r\n\t\"servers\": {\"keep\": {\"transport\": \"stdio\", \"command\": \"a\"}}\r\n}\r\n");
    await expect(applyServerEdit(target, { kind: "remove", id: "keep" }, created.revision)).rejects.toMatchObject({ code: "Conflict" });
    await expect(applyServerEdit(target, { kind: "upsert", id: "two", server }, null)).rejects.toMatchObject({ code: "Conflict" });
    expect(readFileSync(path, "utf8")).toContain("\"keep\"");

    const now = await readMcpFile(target);
    const next = await applyServerEdit(target, { kind: "upsert", id: "two", server }, now.revision);
    const doc = JSON.parse(next.text!) as { note: string; servers: Record<string, unknown> };
    expect(doc.note).toBe("mine");
    expect(Object.keys(doc.servers)).toEqual(["keep", "two"]);
    expect(next.text).toContain("\r\n\t\"servers\"");
    expect(next.text!.replace(/\r\n/g, "")).not.toContain("\n");
    expect(readdirSync(join(target.base, ".cm"))).toEqual(["mcp.json"]);
  });

  it("creates the file on a file system without hard links, never over one made meanwhile", async () => {
    const link = vi.spyOn(fsp, "link");
    try {
      for (const code of ["EPERM", "ENOTSUP", "ENOSYS", "EISDIR"]) {
        link.mockRejectedValue(Object.assign(new Error(code), { code }));
        const target: EditTarget = { scope: "projectLocal", base: temp() };
        const { path, text } = await applyServerEdit(target, { kind: "upsert", id: "one", server }, null);
        expect(readFileSync(path, "utf8"), code).toBe(text);
        await expect(atomicWrite(path, "other", { mode: 0o666, create: true }), code).rejects.toMatchObject({ code: "EEXIST" });
        expect(readFileSync(path, "utf8"), code).toBe(text);
        expect(readdirSync(join(target.base, ".cm")), code).toEqual(["mcp.json"]);
      }
      link.mockRejectedValue(Object.assign(new Error("full"), { code: "ENOSPC" }));
      await expect(applyServerEdit({ scope: "projectLocal", base: temp() }, { kind: "upsert", id: "one", server }, null)).rejects.toMatchObject({ code: "ENOSPC" });
    } finally {
      link.mockRestore();
    }
  });

  it("lets one of two concurrent edits of the same revision win", async () => {
    const target: EditTarget = { scope: "global", base: join(temp(), "global") };
    const results = await Promise.allSettled([
      applyServerEdit(target, { kind: "upsert", id: "a", server }, null),
      applyServerEdit(target, { kind: "upsert", id: "b", server }, null),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(Object.keys((JSON.parse((await readMcpFile(target)).text!) as { servers: object }).servers)).toEqual(["a"]);
  });

  it("refuses unsaved buffers, plaintext secrets and a directory linked out of the root", async () => {
    const base = temp();
    const target: EditTarget = { scope: "projectLocal", base };
    await expect(applyServerEdit(target, { kind: "disable", id: "x" }, null, { isDirty: () => true })).rejects.toMatchObject({ code: "Conflict" });
    for (const bad of [{ ...server, env: { API_KEY: "abc" } }, { ...server, args: ["--token", "abc"] }, { transport: "streamableHttp", url: "https://u:p@example.com" }, { ...server, headers: {} }]) {
      await expect(applyServerEdit(target, { kind: "upsert", id: "x", server: bad }, null)).rejects.toThrow(/plaintext secrets/);
    }
    const outside = temp();
    const linked = temp();
    symlinkSync(outside, join(linked, ".agents"), "junction");
    await expect(applyServerEdit({ scope: "project", base: linked }, { kind: "disable", id: "x" }, null)).rejects.toThrow(/outside the workspace root/);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("editMcpText", () => {
  const text = (doc: unknown): string => JSON.stringify(doc);

  it("disables with a tombstone, re-enables, and removes", () => {
    const start = text({ schemaVersion: 1, servers: { a: server } });
    const disabled = editMcpText(start, { kind: "disable", id: "a" });
    expect(JSON.parse(disabled)).toMatchObject({ disabledServers: ["a"], servers: { a: { enabled: false } } });
    expect(JSON.parse(editMcpText(disabled, { kind: "enable", id: "a" }))).toMatchObject({ disabledServers: [], servers: { a: { enabled: true } } });
    expect(JSON.parse(editMcpText(disabled, { kind: "remove", id: "a" }))).toEqual({ schemaVersion: 1, servers: {}, disabledServers: [] });
    // A tombstone for a server of a lower scope; repeating it changes nothing.
    const lower = editMcpText(null, { kind: "disable", id: "constructor" });
    expect(JSON.parse(lower)).toEqual({ schemaVersion: 1, servers: {}, disabledServers: ["constructor"] });
    expect(editMcpText(lower, { kind: "disable", id: "constructor" })).toBe(lower);
  });

  it("will not rewrite a file it cannot keep intact", () => {
    for (const bad of ["{", "[]", "{\"schemaVersion\":2}", "{\"schemaVersion\":1,\"servers\":{\"a\":1,\"a\":2}}", "{\"schemaVersion\":1,\"servers\":[]}"]) {
      expect(() => editMcpText(bad, { kind: "disable", id: "a" }), bad).toThrow();
    }
    expect(() => editMcpText(null, { kind: "disable", id: "__proto__" })).toThrow(/server id/);
    expect(() => editMcpText(null, { kind: "remove", id: "a" })).toThrow(/does not mention/);
    // The same key in different objects, or a key-like string value, is not a duplicate.
    expect(() => editMcpText("{\"schemaVersion\":1,\"x\":[\"k:\",{\"k\":1},{\"k\":\"k\"}]}", { kind: "disable", id: "a" })).not.toThrow();
  });
});

describe("previewImport", () => {
  it("maps known fields, flags secrets and unsupported ones, copies no secret and changes no source", async () => {
    const root = temp();
    mkdirSync(join(root, ".vscode"));
    const vscodeSource = `// comment\n{"servers": {
      "My Server": {"type": "stdio", "command": "node", "args": ["s.js", "// not a comment"], "cwd": "\${workspaceFolder}/tools", "env": {"MODE": "x", "API_KEY": "SECRET-1", "HOST": "\${input:h}"}, "envFile": ".env"},
      "remote": {"type": "http", "url": "https://example.com/mcp", "headers": {"Authorization": "Bearer SECRET-2"}},
      "old": {"type": "sse", "url": "https://example.com/sse"},
    }, "inputs": []}`;
    const claude = JSON.stringify({ mcpServers: {
      "my-server": { command: "x", args: ["--api-key=SECRET-3"] },
      q: { url: "https://example.com/mcp?token=SECRET-4" },
    } });
    writeFileSync(join(root, ".vscode", "mcp.json"), vscodeSource);
    writeFileSync(join(root, ".mcp.json"), claude);
    const out = await previewImport(root);
    expect(out.problems).toEqual([]);
    expect(out.entries.map((e) => [e.id, e.server !== undefined, e.secrets, e.unsupported])).toEqual([
      ["my-server", true, ["env.API_KEY", "env.HOST"], ["envFile"]],
      ["remote", true, ["headers.Authorization"], []],
      ["old", false, [], ["type"]],
      ["my-server-2", false, ["args[0]"], []],
      ["q", false, ["url"], []],
    ]);
    expect(out.entries[0]!.server).toEqual({ transport: "stdio", command: "node", args: ["s.js", "// not a comment"], env: { MODE: "x" }, cwd: "tools", enabled: false });
    expect(JSON.stringify(out)).not.toMatch(/SECRET-\d/);
    expect(readFileSync(join(root, ".vscode", "mcp.json"), "utf8")).toBe(vscodeSource);
  });

  it("reports an unreadable source without quoting it", async () => {
    const root = temp();
    writeFileSync(join(root, ".mcp.json"), "{\"mcpServers\": {\"a\": SECRET-5");
    const out = await previewImport(root);
    expect(out.problems.map((p) => p.path)).toEqual([".mcp.json"]);
    expect(JSON.stringify(out)).not.toContain("SECRET-5");
  });

  // Both were quadratic: every unmatched opener scanned to the end of the file again.
  it("reads a hostile file of unterminated comments and strings in linear time", async () => {
    const root = temp();
    writeFileSync(join(root, ".mcp.json"), "/*".repeat(120_000));
    mkdirSync(join(root, ".vscode"));
    writeFileSync(join(root, ".vscode", "mcp.json"), '\\"'.repeat(120_000));
    const started = performance.now();
    const out = await previewImport(root);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(out.problems).toHaveLength(2);
  });
});
