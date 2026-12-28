// Manage Memory with more memories than one page: every one can be reached, in a multi-root window from every folder's store.
import { expect, it, vi } from "vitest";
import type { ExtensionContext } from "vscode";
import { registerManagement } from "../src/ui/manage.js";
import { projectStoreHost } from "../src/ui/project-stores.js";

interface Item { label: string; action?: string; m?: { text: string }; alwaysShow?: boolean }
const editor = vi.hoisted(() => ({ commands: new Map<string, () => Promise<void>>(), pick: undefined as undefined | ((items: unknown[]) => unknown), errors: [] as string[] }));
vi.mock("vscode", () => ({
  QuickPickItemKind: { Separator: -1 },
  commands: { registerCommand: (id: string, fn: () => Promise<void>) => { editor.commands.set(id, fn); return { dispose() {} }; } },
  window: { showQuickPick: async (items: unknown[]) => editor.pick?.(items), showErrorMessage: async (m: string) => { editor.errors.push(m); } },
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
