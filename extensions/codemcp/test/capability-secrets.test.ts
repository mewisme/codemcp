// The rules for plaintext secrets, on the cases the gateway's own parser is tested with: what the editor would write or
// import must be what the gateway accepts.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { editMcpText } from "../src/workspace/capabilities/edit.js";
import { previewImport } from "../src/workspace/capabilities/import.js";
import { plaintextSecrets } from "../src/workspace/capabilities/secrets.js";

interface Case { name: string; server: Record<string, unknown>; secrets: string[] }
const cases = JSON.parse(readFileSync(join(__dirname, "../../../crates/capability-config/tests/plaintext-secrets.json"), "utf8")) as Case[];

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "cm-secrets-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.each(cases)("$name", ({ server, secrets }) => {
  it("is found where the gateway finds it, and never written", () => {
    expect(plaintextSecrets(server).sort()).toEqual(secrets);
    const write = (): string => editMcpText(null, { kind: "upsert", id: "a", server });
    if (secrets.length > 0) expect(write).toThrow(/plaintext secrets/);
    else expect(write).not.toThrow();
  });

  it("is named by an import and not copied", async () => {
    const { transport, ...raw } = server;
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { a: { ...raw, type: transport === "stdio" ? "stdio" : "http" } } }));
    const [entry] = (await previewImport(dir)).entries;
    const named = secrets.map((s) => s.slice(1).replace(/^args\/(\d+)$/, "args[$1]").replace("/", "."));
    if (!entry!.server) {
      // An argument cannot be left out, so nothing is copied and the reason is told.
      expect(entry!.secrets.length + entry!.unsupported.length).toBeGreaterThan(0);
      expect(named).toEqual(expect.arrayContaining(entry!.secrets));
      return;
    }
    expect(plaintextSecrets(entry!.server)).toEqual([]);
    expect(entry!.secrets).toEqual(expect.arrayContaining(named.filter((s) => s.startsWith("env."))));
  });
});
