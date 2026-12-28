// Export and import of a large memory store through the real workspace host, its message frames and the real native store.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope } from "@codemcp/protocol";
import { exportMemory, importMemory } from "../src/ui/memory-transfer.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { loadNative } from "../src/workspace/native.js";
import { fakeEditor } from "./support/fake-editor.js";

const PAIR = "0123456789abcdef".repeat(4);
const ext = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const identity = { componentVersion: (require(join(ext, "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION };
const { api } = loadNative(ext, join(tmpdir(), "cm-memory-native-stage"), identity, { load: (f) => require(f) as unknown, platform: process.platform, arch: process.arch });

let dir: string;
let send: (method: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
const store = (id: string) => (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => send("memory.call", { identity: id, method, args });

beforeAll(async () => {
  expect(api, "native module staged").toBeDefined();
  dir = mkdtempSync(join(tmpdir(), "cm-memory-"));
  const open = new Map<string, InstanceType<NonNullable<typeof api>["MemoryStore"]>>();
  const memory = (id: string) => {
    if (!open.has(id)) open.set(id, new api!.MemoryStore(join(dir, `${id.replace(":", "-")}.sqlite`), id));
    return open.get(id);
  };
  const host = new WorkspaceHost({
    identity, native: { state: { state: "loaded", version: identity.componentVersion }, api }, facts: { remoteName: null, platform: "linux", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => [] },
    files: nodeFileAccess(), editor: fakeEditor(new Map()), memory, home: undefined, now: () => Date.now(),
  });
  let seq = 0;
  send = async (method, payload) => {
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`m${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);
    if (r.error) throw new ProtocolError(r.error.code, r.error.message);
    return r.payload;
  };
  await send("hello", {});
});
afterAll(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* the native module still has the databases open */ }
});

describe("a memory store larger than one message", () => {
  it("is exported whole and comes back the same", async () => {
    const memories = Array.from({ length: 3000 }, (_, i) => ({ scope: i % 2 === 0 ? "workspace" : "user", kind: "fact", text: `entry ${i} ${"word ".repeat(80)}`, tags: [`t${i % 5}`], confidence: 0.5 }));
    expect(JSON.stringify(memories).length).toBeGreaterThan(1024 * 1024);
    expect(await importMemory(store("ws1:a"), { format: "codemcp-memory", version: 1, memories })).toEqual({ added: 3000, skipped: 0 });
    const first = await exportMemory(store("ws1:a"));
    expect(await importMemory(store("ws1:b"), JSON.parse(JSON.stringify(first)))).toEqual({ added: 3000, skipped: 0 });
    const second = await exportMemory(store("ws1:b"));
    const content = (doc: Record<string, unknown>) => (doc["memories"] as Record<string, unknown>[]).map(({ scope, kind, text, tags, confidence }) => ({ scope, kind, text, tags, confidence }));
    expect(content(first)).toEqual(memories);
    expect(content(second)).toEqual(memories);
  }, 60_000);
});

describe("a file with more entries than the store has room for", () => {
  it("is refused before anything is saved", async () => {
    const memories = (n: number) => ({ format: "codemcp-memory", version: 1, memories: Array.from({ length: n }, (_, i) => ({ scope: "workspace", kind: "fact", text: `entry ${i} ${"word ".repeat(80)}`, tags: [] })) });
    await importMemory(store("ws1:full"), memories(3000));
    await expect(importMemory(store("ws1:full"), memories(2001))).rejects.toThrow("2000");
    expect(await store("ws1:full")("stats", {})).toMatchObject({ workspace: 3000 });
    expect(await importMemory(store("ws1:full"), memories(2000))).toEqual({ added: 2000, skipped: 0 });
  }, 60_000);
});

describe("a file that is not an export", () => {
  it("is refused before anything is saved; an entry no store accepts is only skipped", async () => {
    const call = vi.fn(async () => ({ added: 1, skipped: 0 }));
    for (const doc of [null, {}, { format: "codemcp-memory", version: 2, memories: [] }, { format: "codemcp-memory", version: 1, memories: Array(5001).fill({}) }]) await expect(importMemory(call, doc)).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValueOnce({ workspace: 0, user: 0, maxEntries: 5000 } as never);
    expect(await importMemory(call, { format: "codemcp-memory", version: 1, memories: [{ text: "x".repeat(2_000_000) }, { text: "ok" }] })).toEqual({ added: 1, skipped: 1 });
  });
});
