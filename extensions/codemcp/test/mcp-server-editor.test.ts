// The `mcp-server` form editor: what it refuses to hold, what it keeps in the file, and when it asks again.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DialogSurface } from "../src/ui/page-dialogs.js";
import type { Loaded, Outcome } from "../src/ui/editors/adapter.js";
import { createMcpServerAdapter, mcpServerTarget, type McpRoot } from "../src/ui/editors/kinds/mcp-server.js";
import type { McpServerDraft, McpServerView } from "../src/ui/editors/kinds/mcp-server-types.js";
import type { EditorTarget } from "../src/ui/editors/protocol.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const dialogs = {} as DialogSurface;
const spec = { transport: "stdio", command: "npx", args: ["tool@1"], cwd: "sub", note: { mine: true }, auth: { type: "env", variable: "TOOL_HOME", credentialRef: "tool" } };

function setup() {
  const roots: McpRoot[] = [0, 1].map((index) => {
    const path = mkdtempSync(join(tmpdir(), "cm-mcped-"));
    dirs.push(path);
    mkdirSync(join(path, ".agents"));
    writeFileSync(join(path, ".agents", "mcp.json"), JSON.stringify({ schemaVersion: 1, extra: 1, servers: { tool: { ...spec, note: index } } }, null, 2));
    return { index, name: "app", path, uri: `file:///r${index}` };
  });
  const dirty = new Set<string>();
  const adapter = createMcpServerAdapter({
    trusted: () => true, roots: () => roots, globalDir: () => ({ dir: undefined, label: "~/.cm" }),
    isDirty: (p) => dirty.has(p), sync: async () => {}, select: async () => {}, changed: () => {}, log: () => {},
  });
  const file = (i: number) => join(roots[i]!.path!, ".agents", "mcp.json");
  const read = (i: number) => JSON.parse(readFileSync(file(i), "utf8")) as { extra: number; servers: Record<string, Record<string, unknown>> };
  const open = async (target: EditorTarget) => {
    const loaded = (await adapter.load(target)) as Loaded<McpServerDraft>;
    const submit = (draft: McpServerDraft, confirmed: boolean): Promise<Outcome<McpServerDraft>> => adapter.submit({ target, draft, loaded, dialogs, confirmed });
    return { loaded, submit };
  };
  return { adapter, roots, dirty, file, read, open };
}

const editTarget = (roots: McpRoot[], root: number): EditorTarget => mcpServerTarget({ id: "tool", source: { scope: "project", path: ".agents/mcp.json", pointer: "", root } }, roots)!;

describe("mcp-server editor", () => {
  it("keeps same-named servers of two roots apart and writes only the opened one", async () => {
    const s = setup();
    const targets = [editTarget(s.roots, 0), editTarget(s.roots, 1)] as const;
    expect(s.adapter.identity(targets[0])).not.toBe(s.adapter.identity(targets[1]));
    const before = readFileSync(s.file(0), "utf8");
    const { loaded, submit } = await s.open(targets[1]);
    // The page cannot redirect an edit to another file.
    const draft = { ...loaded.draft, destination: (await s.open(targets[0])).loaded.draft.destination, args: ["tool@2", "a b"] };
    expect((await submit(draft, false)).type).toBe("review");
    expect((await submit(draft, true)).type).toBe("done");
    expect(readFileSync(s.file(0), "utf8")).toBe(before);
    expect(s.read(1).extra).toBe(1);
    expect(s.read(1).servers["tool"]).toEqual({ ...spec, note: 1, args: ["tool@2", "a b"] });
  });

  it("refuses a dirty source and asks again when the file changed after the review", async () => {
    const s = setup();
    const { loaded, submit } = await s.open(editTarget(s.roots, 0));
    const draft = { ...loaded.draft, command: "node" };
    s.dirty.add(s.file(0));
    expect((await submit(draft, false)).type).toBe("errors");
    s.dirty.clear();
    expect((await submit(draft, false)).type).toBe("review");
    s.dirty.add(s.file(0));
    expect((await submit(draft, true)).type).toBe("errors");
    s.dirty.clear();
    const changed = { ...s.read(0), extra: 2 };
    writeFileSync(s.file(0), JSON.stringify(changed, null, 2));
    expect((await s.adapter.load(editTarget(s.roots, 0)) as Loaded<McpServerDraft>).revision).not.toBe(loaded.revision);
    // The confirmation was for the old file: a new review, nothing written.
    expect((await submit(draft, true)).type).toBe("review");
    expect(s.read(0)).toEqual(changed);
  });

  it("adds a server to the chosen root only after a review and never over an existing one", async () => {
    const s = setup();
    const { loaded, submit } = await s.open({});
    const destination = (loaded.data as McpServerView).destinations.find((x) => x.key === "projectLocal|file:///r1")!.key;
    const draft: McpServerDraft = { ...loaded.draft, destination, id: "web", transport: "streamableHttp", url: "https://example.test/mcp", auth: "bearer", credentialRef: "web" };
    expect((await submit(draft, true)).type).toBe("review");
    expect(() => readFileSync(join(s.roots[1]!.path!, ".cm", "mcp.json"))).toThrow();
    expect((await submit(draft, true)).type).toBe("done");
    expect(JSON.parse(readFileSync(join(s.roots[1]!.path!, ".cm", "mcp.json"), "utf8"))).toEqual({
      schemaVersion: 1, servers: { web: { transport: "streamableHttp", url: "https://example.test/mcp", auth: { type: "bearer", credentialRef: "web" } } },
    });
    expect(await submit({ ...draft, id: "tool", destination: "project|file:///r0" }, false)).toMatchObject({ type: "errors", errors: { id: expect.any(String) } });
  });

  it("refuses more arguments than the gateway takes, but still opens a longer list to shorten it", async () => {
    const s = setup();
    const args = Array.from({ length: 200 }, (_, i) => `a${i}`);
    writeFileSync(s.file(0), JSON.stringify({ schemaVersion: 1, servers: { tool: { ...spec, args } } }));
    const { loaded } = await s.open(editTarget(s.roots, 0));
    expect(loaded.draft.args).toHaveLength(200);
    expect(s.adapter.describe(loaded.draft, loaded)).toMatchObject({ disabled: true, errors: { args: expect.any(String) } });
    expect(s.adapter.describe({ ...loaded.draft, args: args.slice(0, 64) }, loaded).errors).toEqual({});
  });

  it("never holds a secret in a draft, from the page or from the file", async () => {
    const s = setup();
    const base = (await s.open({})).loaded.draft;
    const refused: Partial<McpServerDraft>[] = [
      { transport: "streamableHttp", url: "https://user:pw@example.test/mcp" },
      { transport: "streamableHttp", url: "https://example.test/mcp?api_key=1" },
      { args: ["--token", "abc"] },
      { args: ["--api-key=abc"] },
      { command: "tool --password=abc" },
      { credentialRef: "sk-abcdefghijklmnopqrstuvwxyz" },
    ];
    for (const patch of refused) expect(s.adapter.decode({ ...base, ...patch }), JSON.stringify(patch)).toBeUndefined();
    expect(s.adapter.decode({ ...base, args: ["--token", ""] })).toBeDefined();
    writeFileSync(s.file(0), JSON.stringify({ schemaVersion: 1, servers: { tool: { ...spec, args: ["--token", "hunter2"] } } }));
    const loaded = await s.adapter.load(editTarget(s.roots, 0));
    expect(loaded).toHaveProperty("gone");
    expect(JSON.stringify(loaded)).not.toContain("hunter2");
  });
});
