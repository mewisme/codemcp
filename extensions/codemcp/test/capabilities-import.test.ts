import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSnapshot } from "../src/ui/capabilities-model.js";
import { CapabilityFlows, type CapabilityFlowDeps, type Destination } from "../src/ui/capability-flows.js";
import type { RegistryEntry, RegistryPage } from "../src/ui/capability-registry.js";
import { rawSnapshot } from "./support/capabilities.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "codemcp-cap-import-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

interface Item { label: string; value?: unknown }
interface Script { picks: ((items: Item[]) => unknown)[]; confirm: boolean; search?: (cursor: string | undefined) => RegistryPage }

function harness(script: Script) {
  const offered: Item[][] = [];
  const deps: CapabilityFlowDeps = {
    ui: {
      choose: async (_t, _p, items) => {
        offered.push(items);
        return script.picks.shift()!(items) as never;
      },
      confirm: async () => script.confirm,
      // The suggested id is accepted as it is.
      input: async (request) => request.value ?? "docs",
      info: () => undefined,
      warn: (message) => { throw new Error(message); },
    },
    trusted: () => true,
    enabled: () => true,
    roots: () => [{ index: 0, name: "demo", path: dir }],
    globalDir: () => ({ dir: join(dir, "global"), label: "~/.cm" }),
    request: async () => ({}),
    sync: async () => undefined,
    snapshot: async () => parseSnapshot(rawSnapshot({ roots: [{ index: 0, path: dir }] }))!,
    credentials: undefined as never,
    isDirty: () => false,
    openFile: async () => undefined,
    openExternal: async () => true,
    // Spread, so that the harness also fits a build whose flows have no editor of their own.
    ...{ editServer: () => true },
    review: async () => script.confirm,
    pickBundleFile: async () => undefined,
    changed: () => undefined,
    log: () => undefined,
    search: async (_query, cursor) => script.search!(cursor),
  };
  return { flows: new CapabilityFlows(deps), offered };
}

const read = (...path: string[]): Promise<string> => readFile(join(dir, ...path), "utf8");
const put = async (folder: string, content: string): Promise<void> => {
  await mkdir(join(dir, folder), { recursive: true });
  await writeFile(join(dir, folder, "mcp.json"), content);
};
const first = (items: Item[]): unknown => items[0]!.value;
const scopes = (items: Item[]): string[] => items.map((i) => (i.value as Destination).target.scope);
/** The destination inside the project's shared folder. */
const shared = (items: Item[]): unknown => items[scopes(items).indexOf("project")]!.value;

describe("importing a server", () => {
  const source = JSON.stringify({ servers: { Docs: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer s3cret-value" } } } });

  it("writes the definition without the secret and leaves the source file alone", async () => {
    await put(".vscode", source);
    await harness({ picks: [first, shared], confirm: true }).flows.import();
    const written = await read(".agents", "mcp.json");
    expect(written).toContain("https://mcp.example.com/mcp");
    expect(written).not.toContain("s3cret");
    expect(await read(".vscode", "mcp.json")).toBe(source);
  });

  it("writes nothing when the review is declined", async () => {
    await put(".vscode", source);
    await harness({ picks: [first, shared], confirm: false }).flows.import();
    await expect(read(".agents", "mcp.json")).rejects.toThrow();
  });
});

describe("overriding a server", () => {
  it("copies the definition into a higher scope only and keeps the source", async () => {
    const source = `${JSON.stringify({ schemaVersion: 1, servers: { docs: { transport: "streamableHttp", url: "https://mcp.example.com/mcp" } } }, null, 2)}\n`;
    await put(".agents", source);
    const { flows, offered } = harness({ picks: [first], confirm: true });
    await flows.change("docs", "override");
    expect(scopes(offered[0]!)).toEqual(["projectLocal"]);
    expect(JSON.parse(await read(".cm", "mcp.json"))).toMatchObject({ servers: { docs: { transport: "streamableHttp", url: "https://mcp.example.com/mcp" } } });
    expect(await read(".agents", "mcp.json")).toBe(source);
  });
});

describe("adding from the registry", () => {
  const entry = (over: Partial<RegistryEntry>): RegistryEntry => ({ name: "io.example/docs", title: "Docs", description: "d", version: "1.0.0", id: "docs", notes: [], ...over });
  const pages = (cursor: string | undefined): RegistryPage => cursor === undefined
    ? { entries: [entry({ title: "Legacy" })], nextCursor: "2" }
    : { entries: [entry({ server: { transport: "streamableHttp", url: "https://mcp.example.com/mcp", auth: { type: "bearer", credentialRef: "suggested" } } })] };

  it("pages, offers only what CodeMCP can express and ties the credential to the chosen id", async () => {
    const { flows, offered } = harness({ picks: [(items) => items.at(-1)!.value, first, shared], confirm: true, search: pages });
    await flows.catalog();
    expect(offered[0]![0]!.value).toBeUndefined();
    expect(JSON.parse(await read(".agents", "mcp.json"))).toMatchObject({ servers: { docs: { auth: { type: "bearer", credentialRef: "docs" } } } });
  });

  it("writes nothing when the review is declined", async () => {
    const { flows } = harness({ picks: [(items) => items.at(-1)!.value, first, shared], confirm: false, search: pages });
    await flows.catalog();
    await expect(read(".agents", "mcp.json")).rejects.toThrow();
  });
});
