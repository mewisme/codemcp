// A cancelled embedded run on a machine whose processes cannot be listed: the end of the worker alone proves nothing.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as Proctree from "../src/workspace/proctree.js";
import { runCommand } from "../src/workspace/runner.js";

vi.mock("../src/workspace/proctree.js", async (original) => ({ ...(await original<typeof Proctree>()), treeMembers: () => Promise.resolve(undefined) }));

const bin = join(__dirname, "..", "bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");

describe.skipIf(!existsSync(bin))("a cancelled run whose processes were not listed", () => {
  it("is not reported as gone", async () => {
    const abort = new AbortController();
    let outcome: string | undefined;
    const run = runCommand({ cwd: tmpdir(), timeoutMs: 30_000, signal: abort.signal, backend: "embedded", workerBinary: bin, command: "echo started; sleep 30", onData: () => abort.abort(), onTermination: (t) => (outcome = t.outcome) });
    await expect(run).rejects.toMatchObject({ code: "Cancelled" });
    expect(outcome).toBe("unknown");
  }, 60_000);
});
