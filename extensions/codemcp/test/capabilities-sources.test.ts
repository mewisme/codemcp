import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetL10n, setLanguage, t } from "../src/i18n.js";
import { applyBundle, parseBundle, planBundle, planRemoval, removeBundle } from "../src/ui/capability-bundles.js";
import { parseRegistryPage, searchRegistry } from "../src/ui/capability-registry.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "codemcp-cap-bundle-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const bundle = (over: Record<string, unknown> = {}): string => JSON.stringify({
  schemaVersion: 1, description: "Docs helpers", version: "1.0.0", license: "MIT",
  files: [{ path: "rules/style.md", content: "Be brief.\n" }, { path: "prompts/ask.md", content: "---\ndescription: a\n---\nHi\n" }],
  servers: { docs: { transport: "streamableHttp", url: "https://mcp.example.com/mcp" } }, ...over,
});
const target = () => ({ scope: "project" as const, base: dir });
const read = (path: string): Promise<string> => readFile(join(dir, ".agents", path), "utf8");

describe("a bundle", () => {
  it("carries definition files only", () => {
    for (const path of ["mcp.json", "../x.md", "rules/../../x.md", "capabilities.json", "bundles/a.json", "rules/a.sh"]) {
      expect(() => parseBundle(bundle({ files: [{ path, content: "" }] })), path).toThrow();
    }
    expect(() => parseBundle(bundle({ hooks: [] }))).toThrow();
    expect(() => parseBundle(bundle({ servers: { a: { transport: "stdio", command: "x", env: { API_KEY: "v" } } } }))).toThrow();
  });

  it("is refused when it does not match its own digest, and may name its schema", () => {
    const signed = {
      $schema: "https://example.com/bundle.schema.json", schemaVersion: 1, description: "Trợ lý", version: "1.0.0", license: "MIT",
      files: [{ path: "rules/style.md", content: "Be brief.\n" }],
      // The gateway sorts keys by their UTF-8 bytes, which is not the order of JavaScript strings for these two.
      servers: { docs: { transport: "stdio", command: "x", env: { "\u{1f600}": "2", "\uff5e": "1" } } },
      // Made with another implementation of the documented form.
      digest: "sha256:6b8ed8f09e87249164b588d06ff952a34b06473b1724008e729160721a144b99",
    };
    expect(parseBundle(JSON.stringify(signed)).description).toBe("Trợ lý");
    expect(() => parseBundle(JSON.stringify({ ...signed, license: "Apache-2.0" }))).toThrow(t("capabilities.bundle.error.digest"));
    expect(() => parseBundle(bundle({ digest: null }))).toThrow(t("capabilities.bundle.error.digest"));
  });

  it("says why it was refused in the language of the editor", async () => {
    const english = t("capabilities.bundle.error.not_json");
    const plan = await planBundle(parseBundle(bundle()), target());
    await mkdir(join(dir, ".agents", "rules"), { recursive: true });
    await writeFile(join(dir, ".agents", "rules", "style.md"), "theirs");
    setLanguage("vi");
    try {
      expect(t("capabilities.bundle.error.not_json")).not.toBe(english);
      expect(() => parseBundle("{")).toThrow(t("capabilities.bundle.error.not_json"));
      expect(() => parseBundle(bundle({ servers: { a: { transport: "stdio", command: "x", env: { API_KEY: "v" } } } }))).toThrow(t("capabilities.bundle.error.secret", { server: "a" }));
      await expect(applyBundle(plan)).rejects.toThrow(t("capabilities.bundle.error.changed", { path: "rules/style.md" }));
      await writeFile(join(dir, ".agents", "mcp.json"), "{");
      await expect(planBundle(parseBundle(bundle()), target())).rejects.toThrow(t("capabilities.bundle.error.mcp"));
    } finally {
      resetL10n();
    }
  });

  it("writes every file and the server, with a lock entry for the resolved digest", async () => {
    const plan = await planBundle(parseBundle(bundle()), target());
    expect(plan.writes.map((w) => w.change)).toEqual(["new", "new", "new"]);
    await applyBundle(plan, { lockDigests: async () => new Map([["docs", `sha256:${"c".repeat(64)}`]]) });
    expect(await read("rules/style.md")).toBe("Be brief.\n");
    expect(await read("mcp.json")).toContain("mcp.example.com");
    expect(JSON.parse(await read("capabilities.lock.json"))).toEqual({ entries: { "bundle:bundle": { source: "project", files: { "prompts/ask.md": expect.stringMatching(/^sha256:/), "rules/style.md": expect.stringMatching(/^sha256:[0-9a-f]{64}$/) } }, "mcpServer:docs": { definitionDigest: `sha256:${"c".repeat(64)}`, source: "project" } }, protocol: "2026-07-28", schemaVersion: 1 });
  });

  it("applies nothing when a target changed after the preview", async () => {
    await mkdir(join(dir, ".agents", "rules"), { recursive: true });
    await writeFile(join(dir, ".agents", "rules", "style.md"), "old");
    const plan = await planBundle(parseBundle(bundle()), target());
    await writeFile(join(dir, ".agents", "rules", "style.md"), "theirs");
    await expect(applyBundle(plan)).rejects.toMatchObject({ code: "Conflict" });
    expect(await read("rules/style.md")).toBe("theirs");
    expect(await readdir(join(dir, ".agents"))).toEqual(["rules"]);
  });

  it("puts everything back when a later step fails", async () => {
    await mkdir(join(dir, ".agents", "rules"), { recursive: true });
    await writeFile(join(dir, ".agents", "rules", "style.md"), "old");
    const plan = await planBundle(parseBundle(bundle()), target());
    await expect(applyBundle(plan, { lockDigests: () => Promise.reject(new Error("gateway gone")) })).rejects.toThrow("gateway gone");
    expect(await read("rules/style.md")).toBe("old");
    await expect(read("prompts/ask.md")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(read("mcp.json")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("removing a bundle", () => {
  const install = async (name: string): Promise<void> => {
    await applyBundle(await planBundle(parseBundle(bundle({ name, servers: {} })), target()));
  };
  /** Removes `name` as its lockfile entry records it. */
  const uninstall = async (name: string): Promise<void> => {
    const { entries } = JSON.parse(await read("capabilities.lock.json")) as { entries: Record<string, { files: Record<string, string> }> };
    await removeBundle(await planRemoval({ scope: "project", name, files: entries[`bundle:${name}`]!.files }, target()));
  };

  it("keeps a file that was there before the bundle, also an identical one", async () => {
    await mkdir(join(dir, ".agents", "rules"), { recursive: true });
    await writeFile(join(dir, ".agents", "rules", "style.md"), "Be brief.\n");
    await install("a");
    await uninstall("a");
    expect(await read("rules/style.md")).toBe("Be brief.\n");
    await expect(read("prompts/ask.md")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a file another installed bundle holds, until the last one goes", async () => {
    await install("a");
    await install("b");
    await uninstall("a");
    expect(await read("rules/style.md")).toBe("Be brief.\n");
    await uninstall("b");
    await expect(read("rules/style.md")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("the registry catalog", () => {
  const answer = {
    servers: [
      { server: { name: "io.example/docs", description: "d\u202e", version: "1.2.3", packages: [{ registryType: "npm", identifier: "@example/docs-mcp", version: "1.2.3", runtimeHint: "bash", transport: { type: "stdio" }, runtimeArguments: [{ type: "positional", value: "-c" }], environmentVariables: [{ name: "DOCS_TOKEN", isSecret: true, value: "do-not-copy" }] }] } },
      { server: { name: "io.example/old", version: "1", remotes: [{ type: "sse", url: "https://x.example/sse" }] } },
      { server: { name: "io.example/evil", version: "1", packages: [{ registryType: "npm", identifier: "a && rm -rf /", version: "1", transport: { type: "stdio" } }] } },
    ],
    metadata: { nextCursor: "n" },
  };

  it("makes disabled definitions, ignores the publisher's launcher choices and copies no secret", () => {
    const page = parseRegistryPage(answer)!;
    expect(page.entries[0]!.server).toEqual({ transport: "stdio", command: "npx", args: ["-y", "@example/docs-mcp@1.2.3"], auth: { type: "env", variable: "DOCS_TOKEN", credentialRef: "docs" }, enabled: false });
    expect(JSON.stringify(page)).not.toContain("do-not-copy");
    expect(page.entries.slice(1).map((e) => e.server)).toEqual([undefined, undefined]);
  });

  it("asks the v0.1 API once, without following redirects, and bounds the answer", async () => {
    const calls: { url: URL; init: RequestInit }[] = [];
    const fake = (body: string) => (async (url: URL, init: RequestInit) => { calls.push({ url, init }); return new Response(body); }) as unknown as typeof fetch;
    await searchRegistry("docs", undefined, fake(JSON.stringify(answer)));
    expect(calls[0]!.url.pathname).toBe("/v0.1/servers");
    expect(calls[0]!.url.searchParams.get("search")).toBe("docs");
    expect(calls[0]!.init.redirect).toBe("error");
    await expect(searchRegistry("docs", undefined, fake("x".repeat(2 * 1024 * 1024)))).rejects.toThrow();
  });
});
