// Which store a memory or plan call uses in a multi-root workspace: `project` reaches the data a folder has when it is
// opened alone, only for a folder of the call's own window, and the approval page names folders instead of numbering them.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ExecutionEnvelope } from "@codemcp/protocol";
import { CATALOG, type MemoryHandle, type ToolCtx } from "../src/workspace/catalog.js";
import { parseHostPreview, planPreviews } from "../src/ui/approval-preview.js";
import type { ApprovalRequest } from "../src/ui/approvals.js";

const A = "a".repeat(32);
const B = "b".repeat(32);

/** One in-memory store per identity, as the extension keeps one database per identity. */
function stores(): (identity: string) => MemoryHandle {
  const all = new Map<string, string[]>();
  return (identity) => {
    const rows = all.get(identity) ?? [];
    all.set(identity, rows);
    return {
      call(method, argsJson) {
        const args = JSON.parse(argsJson) as { text?: string };
        if (method === "save") rows.push(String(args.text));
        return JSON.stringify(method === "save" ? { text: args.text } : { memories: rows.map((text) => ({ text })) });
      },
      close() {},
    };
  };
}

const run = async (memory: ToolCtx["memory"], tool: string, args: Record<string, unknown>, identity: string, ids: string[]): Promise<string[]> => {
  const env = { callerId: "alice", workspaceIdentity: identity, roots: { topology: "t1:x", ids: ids.map((i) => `r1:${i}`), names: ids } } as unknown as ExecutionEnvelope;
  const r = await CATALOG[tool]!.run(args, { memory } as unknown as ToolCtx, env);
  return ((r.structuredContent as { memories?: { text: string }[] }).memories ?? []).map((m) => m.text);
};

describe("project memory", () => {
  it("is the folder's own store: visible alone and by project from a larger workspace, never from another folder", async () => {
    const memory = stores();
    await run(memory, "memory_save", { text: "from A alone" }, `ws1:${A}`, [A]);
    await run(memory, "memory_save", { text: "from A+B", project: `r1:${A}` }, "ws1:both", [A, B]);
    expect(await run(memory, "memory_list", {}, `ws1:${A}`, [A])).toEqual(["from A alone", "from A+B"]);
    expect(await run(memory, "memory_list", { project: `r1:${A}` }, "ws1:both", [B, A])).toEqual(["from A alone", "from A+B"]);
    expect(await run(memory, "memory_list", {}, "ws1:both", [A, B])).toEqual([]);
    expect(await run(memory, "memory_list", {}, `ws1:${B}`, [B])).toEqual([]);
  });

  it("refuses a project that is not a folder of this window", async () => {
    const memory = stores();
    for (const project of [`r1:${A}`, `ws1:${A}`, "../x"]) {
      await expect(run(memory, "memory_list", { project }, `ws1:${B}`, [B])).rejects.toMatchObject({ code: "WorkspaceChanged" });
    }
  });
});

describe("approval page in a multi-root workspace", () => {
  const text = "ls";
  const req = { tool: "run_command", subject: null, preview: { kind: "command", complete: true, bytes: 2, sha256: createHash("sha256").update(text).digest("hex"), text, root: 1 } } as unknown as ApprovalRequest;

  it("names the folder a command runs in", () => {
    const facts = planPreviews(req, undefined, parseHostPreview({ roots: ["app", "back"] })).facts;
    expect(facts).toContainEqual({ label: "Workspace folder", value: "back (1)" });
  });

  it("keeps the index when no names are reported", () => {
    const facts = planPreviews(req, undefined, parseHostPreview({})).facts;
    expect(facts).toContainEqual({ label: "Workspace root index", value: "1" });
  });
});
