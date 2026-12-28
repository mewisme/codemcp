// Manage Memory with more memories than one page: every one can be reached, in a multi-root window from every folder's store.
import { expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { ExtensionContext } from "vscode";
import { registerManagement } from "../src/ui/manage.js";
import { projectStoreHost } from "../src/ui/project-stores.js";

interface Item { label: string; action?: string; m?: { text: string }; alwaysShow?: boolean }
const editor = vi.hoisted(() => ({ commands: new Map<string, () => Promise<void>>(), pick: undefined as undefined | ((items: unknown[]) => unknown), errors: [] as string[], input: undefined as string | undefined, confirm: undefined as undefined | ((detail: string) => string | undefined) }));
vi.mock("vscode", () => ({
  QuickPickItemKind: { Separator: -1 },
  commands: { registerCommand: (id: string, fn: () => Promise<void>) => { editor.commands.set(id, fn); return { dispose() {} }; } },
  window: { showQuickPick: async (items: unknown[]) => editor.pick?.(items), showErrorMessage: async (m: string) => { editor.errors.push(m); }, showInputBox: async () => editor.input, showWarningMessage: async (_m: string, o: { detail: string }) => editor.confirm?.(o.detail) },
}));

const back = { id: `r1:${"b".repeat(32)}`, identity: `ws1:${"b".repeat(32)}`, name: "back" };

/** Stores that page like the real one: newest first, `nextBeforeSeq` while a page is full. */
function manager(sizes: Record<string, number>, projects = [back]) {
  const deleted: Record<string, unknown>[] = [];
  const host = projectStoreHost(async (_method, payload) => {
    const args = payload["args"] as { limit: number; beforeSeq?: number };
    if (payload["method"] !== "list") { deleted.push(payload); return {}; }
    const newest = Math.min(sizes[String(payload["identity"])]!, (args.beforeSeq ?? Infinity) - 1);
    const memories = Array.from({ length: Math.min(args.limit, newest) }, (_, i) => ({ id: `m${newest - i}`, seq: newest - i, text: `${String(payload["identity"])} ${newest - i}`, scope: "workspace", kind: "fact", source: "client", principal: "p", confidence: 0.5, verified: true, createdAtUnixMs: 0 }));
    return { memories, nextBeforeSeq: memories.length === args.limit ? memories.at(-1)!.seq : null };
  }, () => "ws1:both", () => projects);
  editor.errors.length = 0;
  registerManagement({ subscriptions: [] } as unknown as ExtensionContext, { call: host, identity: () => "ws1:both", projects: () => projects });
  return { deleted, open: () => editor.commands.get("codemcp.memory.manage")!() };
}

it("reaches an entry of the second page and acts on it", async () => {
  const m = manager({ "ws1:both": 150 }, []);
  const seen: number[] = [];
  editor.pick = (raw) => {
    const items = raw as (Item | string)[];
    if (typeof items[0] === "string") return items.at(-1); // the actions of the chosen entry: delete
    const rows = (items as Item[]).filter((i) => i.m);
    seen.push(rows.length);
    const older = (items as Item[]).find((i) => i.action === "older");
    if (older) expect(older).toMatchObject({ alwaysShow: true });
    return older ?? rows[149];
  };
  await m.open();
  expect(editor.errors).toEqual([]);
  expect(seen).toEqual([100, 150]);
  expect(m.deleted).toMatchObject([{ identity: "ws1:both", method: "delete", args: { id: "m1" } }]);
});

it("pages the store of every folder by its own position", async () => {
  const m = manager({ "ws1:both": 120, [back.identity]: 230 });
  let rows: string[] = [];
  editor.pick = (items) => {
    rows = (items as Item[]).flatMap((i) => (i.m ? [i.m.text] : []));
    return (items as Item[]).find((i) => i.action === "older");
  };
  await m.open();
  expect(editor.errors).toEqual([]);
  expect(rows).toHaveLength(350);
  expect(new Set(rows).size).toBe(350);
});

/** One memory that another window changed after this one listed it: the host refuses the listed revision. */
async function changedElsewhere(action: "Verify as correct" | "Edit text" | "Delete") {
  const stored = { id: "m1", text: "theirs", revision: 2, verified: false };
  const writes: Record<string, unknown>[] = [];
  editor.errors.length = 0;
  registerManagement({ subscriptions: [] } as unknown as ExtensionContext, {
    identity: () => "ws1:both",
    projects: () => [],
    call: async (_method, payload) => {
      const args = payload["args"] as { expectedRevision?: number; text?: string };
      if (payload["method"] === "list") return { memories: [{ ...stored, text: "as listed", revision: 1, scope: "workspace", kind: "fact", source: "client", principal: "p", confidence: 0.5, createdAtUnixMs: 0 }] };
      if (payload["method"] === "get") return stored;
      if (args.expectedRevision !== stored.revision) throw new ProtocolError("Conflict", "the memory is at another revision");
      writes.push(args as Record<string, unknown>);
      return {};
    },
  });
  editor.pick = (items) => (typeof items[0] === "string" ? action : (items as Item[]).find((i) => i.m));
  await editor.commands.get("codemcp.memory.manage")!();
  return writes;
}

it.each(["Verify as correct", "Delete"] as const)("%s leaves a memory that changed since it was listed", async (action) => {
  expect(await changedElsewhere(action)).toEqual([]);
  expect(editor.errors).toEqual([expect.stringContaining("changed elsewhere")]);
});

it("saves an edit over a changed memory only after showing what is saved now", async () => {
  editor.input = "mine";
  let shown = "";
  editor.confirm = (detail) => { shown = detail; return undefined; };
  expect(await changedElsewhere("Edit text")).toEqual([]);
  expect(shown).toContain("-theirs\n+mine");
  editor.confirm = () => "Save my text";
  expect(await changedElsewhere("Edit text")).toMatchObject([{ id: "m1", text: "mine", expectedRevision: 2 }]);
  expect(editor.errors).toEqual([]);
});
