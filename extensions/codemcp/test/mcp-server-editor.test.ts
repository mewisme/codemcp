// The `mcp-server` form editor: what it refuses to hold, what it keeps in the file, and when it asks again.
import { t } from "../src/i18n.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorService } from "../src/ui/editors/service.js";
import type { EditorState } from "../src/ui/editors/protocol.js";
import { savedRow } from "../src/ui/presentation/saved-row.js";
import type { UiState } from "../src/ui/models.js";
import type { DialogSurface } from "../src/ui/page-dialogs.js";
import type { Loaded, Outcome } from "../src/ui/editors/adapter.js";
import { createMcpServerAdapter, mcpServerTarget, type McpRoot } from "../src/ui/editors/kinds/mcp-server.js";
import type { McpServerDraft, McpServerView } from "../src/ui/editors/kinds/mcp-server-types.js";
import type { EditorTarget } from "../src/ui/editors/protocol.js";
import { parseSnapshot } from "../src/ui/capabilities-model.js";
import { rawServer, rawSnapshot, withoutCanParse } from "./support/capabilities.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const dialogs = {} as DialogSurface;
const spec = { transport: "stdio", command: "npx", args: ["tool@1"], cwd: "sub", note: { mine: true }, auth: { type: "env", variable: "TOOL_HOME", credentialRef: "tool" } };

function setup(status = { enabled: true, trusted: true }, snapshot: () => Record<string, unknown> = () => rawSnapshot()) {
  const roots: McpRoot[] = [0, 1].map((index) => {
    const path = mkdtempSync(join(tmpdir(), "cm-mcped-"));
    dirs.push(path);
    mkdirSync(join(path, ".agents"));
    writeFileSync(join(path, ".agents", "mcp.json"), JSON.stringify({ schemaVersion: 1, extra: 1, servers: { tool: { ...spec, note: index } } }, null, 2));
    return { index, name: "app", path, uri: `file:///r${index}` };
  });
  const dirty = new Set<string>();
  const listeners = new Set<() => void>();
  const adapter = createMcpServerAdapter({
    trusted: () => status.trusted, enabled: () => status.enabled, roots: () => roots, globalDir: () => ({ dir: undefined, label: "~/.cm" }),
    isDirty: (p) => dirty.has(p), snapshot: async () => parseSnapshot({ roots, ...snapshot() })!, sync: async () => {}, select: async () => "tool-alias", changed: () => {}, log: () => {},
    watch: (listener) => { listeners.add(listener); return { dispose: () => { listeners.delete(listener); } }; },
  });
  const file = (i: number) => join(roots[i]!.path!, ".agents", "mcp.json");
  const read = (i: number) => JSON.parse(readFileSync(file(i), "utf8")) as { extra: number; servers: Record<string, Record<string, unknown>> };
  const open = async (target: EditorTarget) => {
    const loaded = (await adapter.load(target)) as Loaded<McpServerDraft>;
    const submit = (draft: McpServerDraft, confirmed: boolean): Promise<Outcome<McpServerDraft>> => adapter.submit({ target, draft, loaded, dialogs, confirmed });
    return { loaded, submit };
  };
  /** A definition file changed on disk. */
  const changed = (): void => { for (const l of [...listeners]) l(); };
  return { adapter, roots, dirty, file, read, open, changed };
}

const editTarget = (roots: McpRoot[], root: number): EditorTarget => mcpServerTarget({ id: "tool", source: { scope: "project", path: ".agents/mcp.json", pointer: "", root, folder: roots[root]!.path! } }, roots)!;

describe("mcp-server editor", () => {
  it("follows the folder a server was listed from, never the folder now at its old index", () => {
    const listed = { id: "tool", source: { scope: "project" as const, path: ".agents/mcp.json", pointer: "", root: 0, folder: "/w/front" } };
    const at = (index: number, path: string) => ({ index, name: path, path, uri: `file://${path}` });
    expect(mcpServerTarget(listed, [at(0, "/w/back"), at(1, "/w/front")])).toMatchObject({ root: "file:///w/front" });
    expect(mcpServerTarget(listed, [at(0, "/w/back")])).toBeUndefined();
  });

  it("keeps a draft while the file cannot be read or trust is away, and drops it once the server is gone", async () => {
    const status = { enabled: true, trusted: true };
    const s = setup(status);
    const target = editTarget(s.roots, 0);
    const service = new EditorService({ show: async () => {}, ask: () => dialogs, reveal: () => {}, changed: () => {}, newId: () => "d1", log: () => {} });
    service.register(s.adapter);
    await service.open("mcp-server", target);
    const states: EditorState[] = [];
    const session = service.attach("d1", "mcp-server", { post: (state) => { states.push(state); }, dialogs, close: () => {} })!;
    await session.handle({ type: "editor.ready" });
    const draft = { ...(states.at(-1)!.draft as McpServerDraft), command: "node" };
    await session.handle({ type: "editor.draft", seq: 1, rev: states.at(-1)!.rev, draft });
    const before = readFileSync(s.file(0), "utf8");

    writeFileSync(s.file(0), `${before.slice(0, -1)},`);
    await session.submit(false);
    expect(states.at(-1)).toMatchObject({ status: "editing", draft, banner: { tone: "error" } });
    status.trusted = false;
    await expect(s.adapter.load(target)).rejects.toThrow("trust");
    status.trusted = true;

    service.detach("d1", session);
    const reads = vi.spyOn(s.adapter, "load");
    s.changed();
    await expect(reads.mock.results.at(-1)!.value).rejects.toThrow("cannot be read");
    expect(service.drafts.has("d1")).toBe(true);
    writeFileSync(s.file(0), JSON.stringify({ schemaVersion: 1, servers: {} }));
    s.changed();
    await vi.waitFor(() => expect(service.drafts.has("d1")).toBe(false));
    service.dispose();
  });

  it("names the saved row by the alias the server is listed under, and lists a new draft by its typed id", async () => {
    const s = setup();
    const { loaded, submit } = await s.open(editTarget(s.roots, 0));
    const draft = { ...loaded.draft, command: "node" };
    await submit(draft, false);
    expect(await submit(draft, true)).toEqual({ type: "done", focus: { route: "capabilities", tab: "servers", id: "tool-alias" } });
    const listed = { capSnapshot: { servers: [{ alias: "tool-alias" }] } } as unknown as UiState;
    const saved = { route: "capabilities" as const, tab: "servers", id: "tool-alias" };
    expect(savedRow(saved, {} as UiState, {} as never)).toBeUndefined();
    expect(savedRow(saved, listed, {} as never)).toEqual({ row: "server.tool-alias" });

    const service = new EditorService({ show: async () => {}, ask: () => dialogs, reveal: () => {}, changed: () => {}, newId: () => "n1", log: () => {} });
    service.register(s.adapter);
    await service.open("mcp-server", {});
    const record = service.drafts.get("n1")!;
    record.draft = { id: "weather" };
    record.pending = true;
    expect(service.allDrafts()).toMatchObject([{ name: "weather" }]);
    // The title of an edit already names the server.
    await service.open("mcp-server", editTarget(s.roots, 0));
    const edited = service.drafts.list().find((r) => r.target.id === "tool")!;
    edited.pending = true;
    const summary = service.allDrafts().find((d) => d.id === edited.id)!;
    expect(summary).toEqual(expect.not.objectContaining({ name: expect.anything() }));
    service.dispose();
  });

  it("asks again, writing nothing, when the server's trust is revoked after the review", async () => {
    let trust = "trusted";
    const s = setup(undefined, () => rawSnapshot({ servers: [rawServer({ id: "tool", trust })] }));
    const { loaded, submit } = await s.open(editTarget(s.roots, 0));
    const draft = { ...loaded.draft, command: "node" };
    expect((await submit(draft, false)).type).toBe("review");
    const before = readFileSync(s.file(0), "utf8");
    trust = "untrusted";
    expect((await submit(draft, true)).type).toBe("review");
    expect(readFileSync(s.file(0), "utf8")).toBe(before);
    expect((await submit(draft, true)).type).toBe("done");
  });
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

  it("asks again when Capabilities or the lock change under a review, and says that saving is not activating", async () => {
    const status = { enabled: true, trusted: true };
    const s = setup(status);
    const { loaded, submit } = await s.open(editTarget(s.roots, 0));
    const draft = { ...loaded.draft, command: "node" };
    const note = async (confirmed: boolean): Promise<string> => {
      const got = await submit(draft, confirmed);
      if (got.type !== "review") throw new Error(got.type);
      return got.review.note ?? "";
    };
    expect(await note(false)).not.toContain("writes the file only");
    const before = readFileSync(s.file(0), "utf8");
    status.enabled = false;
    expect(await note(true)).toContain("writes the file only");
    writeFileSync(join(s.roots[0]!.path!, ".agents", "capabilities.lock.json"), JSON.stringify({ entries: { "mcpServer:tool": { definitionDigest: `sha256:${"a".repeat(64)}` } } }));
    expect(await note(true)).toContain("pins this server");
    expect(readFileSync(s.file(0), "utf8")).toBe(before);
    expect((await submit(draft, true)).type).toBe("done");
    expect(s.read(0).servers["tool"]!["command"]).toBe("node");
  });

  it("writes nothing into a project once trust is withdrawn after the review", async () => {
    const status = { enabled: true, trusted: true };
    const s = setup(status);
    const { loaded, submit } = await s.open(editTarget(s.roots, 0));
    const draft = { ...loaded.draft, command: "node" };
    expect((await submit(draft, false)).type).toBe("review");
    const before = readFileSync(s.file(0), "utf8");
    status.trusted = false;
    expect(await submit(draft, true)).toMatchObject({ type: "errors", banner: { title: expect.stringContaining("trust") } });
    expect(readFileSync(s.file(0), "utf8")).toBe(before);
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

  it("checks an address on the Node of the oldest supported editor, which has no URL.canParse", async () => {
    vi.stubGlobal("URL", withoutCanParse());
    try {
      const s = setup();
      const { loaded } = await s.open({});
      const errors = (url: string) => s.adapter.describe({ ...loaded.draft, id: "web", transport: "streamableHttp", url }, loaded).errors;
      expect(errors("https://example.test/mcp")).toEqual({});
      for (const bad of ["https://", "http://example.test/mcp"]) expect(errors(bad), bad).toEqual({ url: t("capabilities.add.url_invalid") });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses the header and variable names the gateway refuses", async () => {
    const s = setup();
    const { loaded } = await s.open({});
    const refused = (transport: "stdio" | "streamableHttp", authName: string): boolean =>
      "authName" in s.adapter.describe({ ...loaded.draft, id: "web", transport, auth: transport === "stdio" ? "env" : "header", authName, credentialRef: "web" }, loaded).errors!;
    for (const name of ["Host", "content-type", "Mcp-Session-Id", "X Key", "x".repeat(65)]) expect(refused("streamableHttp", name), name).toBe(true);
    for (const name of ["X-Api-Key", "1-Key", "Hostname"]) expect(refused("streamableHttp", name), name).toBe(false);
    for (const name of ["MY-VAR", "1VAR"]) expect(refused("stdio", name), name).toBe(true);
    for (const name of ["MY_VAR", "ProgramFiles(x86)"]) expect(refused("stdio", name), name).toBe(false);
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
    // The entry exists, so this is an error that keeps a draft and not `gone`.
    const failed = await s.adapter.load(editTarget(s.roots, 0)).then(() => undefined, (e: Error) => e.message);
    expect(failed).toBe(t("editor.mcp.unsupported"));
  });
  it("answers an error for an entry the form cannot represent, and gone only once it is absent", async () => {
    const s = setup();
    for (const broken of [5, { ...spec, transport: "sse" }, { ...spec, args: "half" }]) {
      writeFileSync(s.file(0), JSON.stringify({ schemaVersion: 1, servers: { tool: broken } }));
      await expect(s.adapter.load(editTarget(s.roots, 0)), JSON.stringify(broken)).rejects.toThrow(t("editor.mcp.unsupported"));
    }
    writeFileSync(s.file(0), JSON.stringify({ schemaVersion: 1, servers: {} }));
    expect(await s.adapter.load(editTarget(s.roots, 0))).toHaveProperty("gone");
  });
});
